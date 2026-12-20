// Subtitle Studio.app: a menu-bar app that runs the church computer's subtitle runner (runner/daemon.py,
// with the Python, ffmpeg, yt-dlp and fonts inside this bundle) as its own child, and shows what it is doing.
// Built by scripts/build-mac-app.sh. Decided by Opus-5.5 (DESIGN.md "The Mac app").
//
// Nothing secret is stored by this app: the runner key goes into the login keychain through
// /usr/bin/security -i (on its stdin, never in argv or a file), where the runner reads it.
import AppKit
import IOKit.pwr_mgt
import ServiceManagement

let keychainService = "heartbeat-subtitle-runner"
let keyPattern = "^[a-z0-9][a-z0-9-]{0,39}\\.[A-Za-z0-9_-]{20,200}$"

enum Paths {
    static let fm = FileManager.default
    static let home = fm.homeDirectoryForCurrentUser
    static let support = home.appendingPathComponent("Library/Application Support/Subtitle Studio")
    static let logs = home.appendingPathComponent("Library/Logs/Subtitle Studio")
    static let status = support.appendingPathComponent("runner-status.json")
    /// The job folders: each stage's outputs, kept for going back (the runner's stage cache). The runner's
    /// own default, named here so the menu can measure and clear it.
    static let work = home.appendingPathComponent("Library/Application Support/heartbeat-subtitles")
    /// Where "Pause this video" / "Resume" leave a request file for the runner (pause-<job id>, resume-<job id>).
    static let control = support.appendingPathComponent("control")
    static let log = logs.appendingPathComponent("runner.log")
    static let res = Bundle.main.resourceURL!
    static let python = res.appendingPathComponent("python/bin/python3")
    static let daemon = res.appendingPathComponent("app/app/subtitle-studio/runner/daemon.py")
    static let bin = res.appendingPathComponent("bin")
}

enum Settings {
    static let d = UserDefaults.standard
    static var base: String { (Bundle.main.object(forInfoDictionaryKey: "HBStudioBase") as? String) ?? "https://live-translate.heartbeatchurch.com.au" }
    static var name: String? {
        get { d.string(forKey: "runnerName") }
        set { d.set(newValue, forKey: "runnerName") }
    }
    static var recordings: String {
        get { d.string(forKey: "recordings") ?? Paths.home.appendingPathComponent("Movies/Church recordings").path }
        set { d.set(newValue, forKey: "recordings") }
    }
    static var output: String {
        get { d.string(forKey: "output") ?? Paths.home.appendingPathComponent("Movies/Subtitled Sermons").path }
        set { d.set(newValue, forKey: "output") }
    }
    static var paused: Bool {
        get { d.bool(forKey: "paused") }
        set { d.set(newValue, forKey: "paused") }
    }
    /// "local" (Whisper on this Mac, the default: decided by Charles 2026-12-13) or "azure" (through the website).
    static var asr: String {
        get { d.string(forKey: "asr") == "azure" ? "azure" : "local" }
        set { d.set(newValue, forKey: "asr") }
    }
}

/// The two folders the runner needs. The defaults are made on first run; a folder someone chose that has
/// since gone (renamed, deleted, a drive unplugged) is reported in the menu with a "Choose…" item, and the
/// runner is not started until it is back, so there is no error loop.
enum Folders {
    struct Missing { let what: String; let path: String; let choose: Selector }

    static func isDir(_ path: String) -> Bool {
        var dir: ObjCBool = false
        return Paths.fm.fileExists(atPath: path, isDirectory: &dir) && dir.boolValue
    }

    /// Makes the default folders (never a chosen one: a missing chosen folder is a problem to show).
    static func makeDefaults() {
        for (key, path) in [("recordings", Settings.recordings), ("output", Settings.output)]
        where Settings.d.string(forKey: key) == nil && !isDir(path) {
            try? Paths.fm.createDirectory(atPath: path, withIntermediateDirectories: true)
        }
    }

    static func missing() -> Missing? {
        makeDefaults()
        if !isDir(Settings.recordings) {
            return Missing(what: "recordings folder", path: Settings.recordings, choose: #selector(App.chooseRecordings))
        }
        if !isDir(Settings.output) {
            return Missing(what: "finished videos folder", path: Settings.output, choose: #selector(App.chooseOutput))
        }
        return nil
    }
}

/// The stage cache on this Mac: one folder per job, named by its id (DESIGN.md "0.5.2: the stage cache").
enum JobCache {
    static func folders() -> [URL] {
        let names = (try? Paths.fm.contentsOfDirectory(atPath: Paths.work.path)) ?? []
        return names.filter { $0.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil }
            .map { Paths.work.appendingPathComponent($0) }
            .filter { (try? $0.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])).map { $0.isDirectory == true && $0.isSymbolicLink != true } ?? false }
    }

    /// (bytes, jobs), measured here when the runner is not running to say it.
    static func measure() -> (Int64, Int) {
        var total: Int64 = 0
        let dirs = folders()
        for d in dirs {
            let e = Paths.fm.enumerator(at: d, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey])
            while let f = e?.nextObject() as? URL {
                if let v = try? f.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]), v.isRegularFile == true {
                    total += Int64(v.fileSize ?? 0)
                }
            }
        }
        return (total, dirs.count)
    }

    static func words(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}

/// What the runner last wrote to runner-status.json (every 2 s).
struct RunnerStatus {
    var online = false, paused = false, lowDisk = false
    var problem: String?
    var jobs: [[String: Any]] = []
    var pausedJobs: [[String: Any]] = []
    var at: Double = 0
    var cacheBytes: Int64?, cacheJobs: Int?

    static func read() -> RunnerStatus? {
        guard let data = try? Data(contentsOf: Paths.status),
              let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        var s = RunnerStatus()
        s.online = o["online"] as? Bool ?? false
        s.paused = o["paused"] as? Bool ?? false
        s.lowDisk = o["low_disk"] as? Bool ?? false
        s.problem = o["problem"] as? String
        s.jobs = o["jobs"] as? [[String: Any]] ?? []
        s.pausedJobs = o["paused_jobs"] as? [[String: Any]] ?? []
        s.at = o["at"] as? Double ?? 0
        if let c = o["cache"] as? [String: Any] {
            s.cacheBytes = (c["bytes"] as? NSNumber)?.int64Value
            s.cacheJobs = (c["jobs"] as? NSNumber)?.intValue
        }
        return s
    }
}

let stageWords: [String: String] = [
    "fetching": "getting the video", "transcribing": "writing out the English", "resolving": "checking unsure words",
    "translating": "translating", "building": "getting the style ready", "rendering": "making the video",
    "delivering": "saving it", "publishing": "putting the subtitles on YouTube",
]

func sentence(_ s: String) -> String { s.prefix(1).uppercased() + s.dropFirst() }

/// A job id is 32 lowercase hex digits; anything else never becomes a file name or a web address.
func validJobId(_ id: String?) -> Bool { id?.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil }

func shortTitle(_ t: String?) -> String {
    let t = (t?.isEmpty == false ? t! : "a video")
    return t.count > 48 ? String(t.prefix(47)) + "…" : t
}

func run(_ path: String, _ args: [String], stdin: String? = nil) -> Int32 {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    let pipe = Pipe()
    if stdin != nil { p.standardInput = pipe }
    do { try p.run() } catch { return -1 }
    if let s = stdin {
        pipe.fileHandleForWriting.write(s.data(using: .utf8)!)
        try? pipe.fileHandleForWriting.close()
    }
    p.waitUntilExit()
    return p.terminationStatus
}

func haveKey(_ name: String) -> Bool {
    // No -w: this only asks whether the item exists, it never reads the key.
    run("/usr/bin/security", ["find-generic-password", "-s", keychainService, "-a", name]) == 0
}

extension NSFont {
    var bold: NSFont { NSFontManager.shared.convert(self, toHaveTrait: .boldFontMask) }
}

final class Runner {
    private(set) var process: Process?
    private var stopping = false
    private var restarts: [Date] = []
    private var assertion: IOPMAssertionID = 0
    var lastExit: String?
    /// Not running because a folder is missing: started again as soon as it is back.
    var folderStopped = false

    var running: Bool { process?.isRunning ?? false }

    func start() {
        guard !running, let name = Settings.name, haveKey(name) else { return }
        if Folders.missing() != nil { folderStopped = true; return }   // the menu says which; tick() starts it once back
        folderStopped = false
        stopping = false
        try? Paths.fm.createDirectory(at: Paths.support, withIntermediateDirectories: true)
        try? Paths.fm.createDirectory(at: Paths.logs, withIntermediateDirectories: true)
        rotateLog()
        if !Paths.fm.fileExists(atPath: Paths.log.path) { Paths.fm.createFile(atPath: Paths.log.path, contents: nil) }
        try? Paths.fm.removeItem(at: Paths.status)
        guard let out = try? FileHandle(forWritingTo: Paths.log) else { lastExit = "cannot write the log"; return }
        out.seekToEndOfFile()
        let p = Process()
        p.executableURL = Paths.python
        p.arguments = ["-u", Paths.daemon.path, "--base", Settings.base, "--name", name]
        var env: [String: String] = [
            "HOME": Paths.home.path,
            "PATH": "\(Paths.bin.path):\(Paths.python.deletingLastPathComponent().path):/usr/bin:/bin:/usr/sbin:/sbin",
            "LANG": "en_US.UTF-8",
            "PYTHONDONTWRITEBYTECODE": "1",   // the bundle is signed: nothing may be written into it
            "PYTHONNOUSERSITE": "1",
            "SUBS_RECORDINGS": Settings.recordings,
            "SUBS_DELIVER_TO": "local:" + Settings.output,
            "SUBS_PROVIDER": "worker",
            "SUBS_ASR": Settings.asr,
            // Whisper models are fetched on first use into the app's own folder, not into the .dmg.
            "HF_HOME": Paths.support.appendingPathComponent("models").path,
            "HF_HUB_DISABLE_TELEMETRY": "1",
            "SUBS_YOUTUBE_TRACKS": "0",
            "SUBS_STATUS_FILE": Paths.status.path,
            "SUBS_CONTROL": Paths.control.path,
            "SUBS_WORKDIR": Paths.work.path,   // the runner's default, said out loud: the menu measures and clears it
            "SUBS_PARENT_PID": String(ProcessInfo.processInfo.processIdentifier),
            "SUBS_START_PAUSED": Settings.paused ? "1" : "0",
            "SSL_CERT_FILE": Paths.res.appendingPathComponent("python/lib/python3.13/site-packages/certifi/cacert.pem").path,
        ]
        if let tmp = ProcessInfo.processInfo.environment["TMPDIR"] { env["TMPDIR"] = tmp }
        if let u = ProcessInfo.processInfo.environment["USER"] { env["USER"] = u }
        p.environment = env
        p.standardOutput = out
        p.standardError = out
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async { self?.exited(proc) }
        }
        do {
            try p.run()
            process = p
            log("Subtitle Studio started the runner (pid \(p.processIdentifier)).")
            holdAwake(true)
        } catch {
            lastExit = "could not start: \(error.localizedDescription)"
        }
    }

    private func exited(_ p: Process) {
        holdAwake(false)
        if p !== process { return }
        process = nil
        log("The runner stopped (exit \(p.terminationStatus)).")
        if stopping { return }
        lastExit = "The runner stopped (exit \(p.terminationStatus)). See Show log…"
        // Restart, but not in a tight loop: at most 5 times in 10 minutes.
        restarts = restarts.filter { $0.timeIntervalSinceNow > -600 } + [Date()]
        if restarts.count <= 5 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
                if self?.stopping == false { self?.start() }
            }
        }
    }

    /// SIGTERM, then wait up to `wait` seconds (the runner stops its stage processes first), then SIGKILL.
    func stop(wait: TimeInterval = 25) {
        stopping = true
        guard let p = process, p.isRunning else { process = nil; return }
        p.terminate()
        let until = Date().addingTimeInterval(wait)
        while p.isRunning && Date() < until { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        process = nil
        holdAwake(false)
    }

    func restart() {
        stop()
        restarts = []
        lastExit = nil
        start()
    }

    func setPaused(_ on: Bool) {
        Settings.paused = on
        // Resume (SIGUSR2) also makes the runner ask for work at once.
        if let p = process, p.isRunning { kill(p.processIdentifier, on ? SIGUSR1 : SIGUSR2) }
    }

    /// "Check for work now": SIGHUP makes both of the runner's slots ask the website straight away.
    func checkNow() {
        if let p = process, p.isRunning { kill(p.processIdentifier, SIGHUP) } else { start() }
    }

    /// A folder went missing while it ran: stop, rather than let every job fail on it.
    func stopForMissingFolder() {
        guard running else { return }
        log("A folder is missing: stopping the runner until it is back or another is chosen.")
        stop()
        folderStopped = true
    }

    /// Keep the Mac from idle-sleeping while the runner runs (as caffeinate -i did for the old installer).
    private func holdAwake(_ on: Bool) {
        if on, assertion == 0 {
            IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                                        IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                        "Subtitle Studio is making subtitles" as CFString, &assertion)
        } else if !on, assertion != 0 {
            IOPMAssertionRelease(assertion)
            assertion = 0
        }
    }

    private func rotateLog() {
        if let a = try? Paths.fm.attributesOfItem(atPath: Paths.log.path), (a[.size] as? Int ?? 0) > 5_000_000 {
            let old = Paths.logs.appendingPathComponent("runner.1.log")
            try? Paths.fm.removeItem(at: old)
            try? Paths.fm.moveItem(at: Paths.log, to: old)
        }
    }

    func log(_ s: String) {
        let line = "\(ISO8601DateFormatter().string(from: Date())) [app] \(s)\n"
        if let h = try? FileHandle(forWritingTo: Paths.log) {
            h.seekToEndOfFile()
            h.write(line.data(using: .utf8)!)
            try? h.close()
        }
    }
}

final class LogWindow: NSObject, NSWindowDelegate {
    private var window: NSWindow?
    private var text: NSTextView?
    private var timer: Timer?

    func show() {
        if window == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 820, height: 480),
                             styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
            w.title = "Subtitle Studio: what the church computer is doing"
            w.isReleasedWhenClosed = false
            w.delegate = self
            let scroll = NSTextView.scrollableTextView()
            let tv = scroll.documentView as! NSTextView
            tv.isEditable = false
            tv.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
            w.contentView = scroll
            w.center()
            window = w
            text = tv
        }
        refresh()
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.refresh() }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }

    func windowWillClose(_ notification: Notification) {
        timer?.invalidate()
        timer = nil
    }

    private func refresh() {
        guard let tv = text, let h = try? FileHandle(forReadingFrom: Paths.log) else { return }
        defer { try? h.close() }
        let size = (try? h.seekToEnd()) ?? 0
        try? h.seek(toOffset: size > 200_000 ? size - 200_000 : 0)
        let s = String(decoding: h.readDataToEndOfFile(), as: UTF8.self)
        if tv.string == s { return }
        let atEnd = (tv.enclosingScrollView?.verticalScroller?.floatValue ?? 1) > 0.98
        tv.string = s
        if atEnd { tv.scrollToEndOfDocument(nil) }
    }
}

final class App: NSObject, NSApplicationDelegate, NSMenuDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let runner = Runner()
    let logWindow = LogWindow()
    var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        item.button?.image = NSImage(systemSymbolName: "captions.bubble", accessibilityDescription: "Subtitle Studio")
        item.button?.imagePosition = .imageLeading
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        runner.start()
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.tick() }
        tick()
        if Settings.name == nil || !haveKey(Settings.name!) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.setKey() }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        runner.stop()
    }

    /// One line for the menu, and the overall % beside the icon while a job runs.
    func summary() -> (String, String) {
        guard let name = Settings.name, haveKey(name) else { return ("Needs its runner key: choose “Set runner key…”", "") }
        if let m = Folders.missing() {
            return ("The \(m.what) is missing: \((m.path as NSString).abbreviatingWithTildeInPath)\nChoose it again below; nothing runs until then.", "!")
        }
        let s = RunnerStatus.read()
        if !runner.running {
            if let p = s?.problem { return ("Problem: \(p)", "!") }
            return (runner.lastExit ?? "Not running", "!")
        }
        guard let s = s, Date().timeIntervalSince1970 - s.at < 15 else { return ("Starting…", "") }
        if let p = s.problem { return ("Problem: \(p)", "!") }
        if let j = s.jobs.first {
            // The details of each video are listed under this line (see jobItems).
            let short = (j["overall"] as? Double).map { "\(Int(($0 * 100).rounded()))%" } ?? ""
            return (s.jobs.count == 1 ? "Working on a video" : "Working on \(s.jobs.count) videos", short)
        }
        if s.paused { return ("Paused: finishes what it is doing, takes nothing new", "") }
        if s.lowDisk { return ("Online, but the disk is nearly full: no big jobs", "") }
        return s.online ? ("Online, waiting for work", "") : ("Can't reach the website. Is the internet on?", "!")
    }

    func tick() {
        if Folders.missing() != nil { runner.stopForMissingFolder() } else if !runner.running && runner.folderStopped { runner.start() }
        let (_, short) = summary()
        item.button?.title = short.isEmpty ? "" : " " + short
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let (line, _) = summary()
        for (i, part) in line.split(separator: "\n").enumerated() {
            let m = NSMenuItem(title: String(part), action: nil, keyEquivalent: "")
            m.isEnabled = false
            if i > 0 { m.indentationLevel = 1 }
            menu.addItem(m)
        }
        menu.addItem(.separator())
        if runner.running, let s = RunnerStatus.read(), Date().timeIntervalSince1970 - s.at < 15 {
            if jobItems(menu, s) { menu.addItem(.separator()) }
        }
        if let m = Folders.missing() {
            add(menu, "Choose the \(m.what)…", m.choose)
            menu.addItem(.separator())
        }
        add(menu, "Check for work now", #selector(checkNow))
        let (bytes, jobs) = cacheNow()
        let cache = add(menu, "Cached jobs: \(JobCache.words(bytes)) — Clear…", #selector(clearCache))
        cache.isEnabled = jobs > 0
        cache.toolTip = "The videos, sound and English kept on this Mac for \(jobs) job\(jobs == 1 ? "" : "s"), so going back to an earlier step does not download or transcribe again."
        add(menu, "Show log…", #selector(showLog))
        add(menu, "Open Subtitle Studio website", #selector(openSite))
        menu.addItem(.separator())
        add(menu, "Recordings folder: \((Settings.recordings as NSString).lastPathComponent)…", #selector(chooseRecordings))
        add(menu, "Finished videos folder: \((Settings.output as NSString).lastPathComponent)…", #selector(chooseOutput))
        add(menu, Settings.name.map { "Set runner key… (now: \($0))" } ?? "Set runner key…", #selector(setKey))
        let asr = NSMenuItem(title: "Transcription", action: nil, keyEquivalent: "")
        let sub = NSMenu()
        let local = add(sub, "Whisper on this Mac (the model downloads the first time)", #selector(useWhisper))
        local.state = Settings.asr == "local" ? .on : .off
        let azure = add(sub, "Azure, through the website", #selector(useAzure))
        azure.state = Settings.asr == "azure" ? .on : .off
        asr.submenu = sub
        menu.addItem(asr)
        let login = add(menu, "Start at login", #selector(toggleLogin))
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(.separator())
        add(menu, Settings.paused ? "Resume the church computer" : "Pause the church computer (all videos)", #selector(togglePause))
        add(menu, "Quit Subtitle Studio", #selector(quit), key: "q")
    }

    /// For each video being worked on: its title, the step and % of the whole job, the live line, the last
    /// few lines in a submenu, and Pause / Open. Then the videos paused from here, each with Resume.
    /// Returns whether anything was added.
    func jobItems(_ menu: NSMenu, _ s: RunnerStatus) -> Bool {
        var any = false
        for j in s.jobs {
            guard let id = (j["id"] as? String) ?? (j["job"] as? String), validJobId(id) else { continue }
            any = true
            let title = NSMenuItem(title: shortTitle(j["title"] as? String), action: nil, keyEquivalent: "")
            title.isEnabled = false
            title.attributedTitle = NSAttributedString(string: title.title, attributes: [.font: NSFont.menuFont(ofSize: 0).bold])
            menu.addItem(title)
            let step = sentence(stageWords[(j["stage"] as? String) ?? ""] ?? "working")
            let pct = (j["overall"] as? Double).map { ": \(Int(($0 * 100).rounded()))% done" } ?? ""
            info(menu, step + pct)
            if let now = j["now"] as? String, !now.isEmpty { info(menu, now) }
            let sub = NSMenu()
            let lines = (j["lines"] as? [String]) ?? []
            if lines.isEmpty { let m = NSMenuItem(title: "Nothing to say yet", action: nil, keyEquivalent: ""); m.isEnabled = false; sub.addItem(m) }
            for l in lines.suffix(5) { let m = NSMenuItem(title: l, action: nil, keyEquivalent: ""); m.isEnabled = false; sub.addItem(m) }
            let what = NSMenuItem(title: "What it's doing", action: nil, keyEquivalent: "")
            what.submenu = sub
            what.indentationLevel = 1
            menu.addItem(what)
            let pause = add(menu, "Pause this video", #selector(pauseVideo(_:)))
            pause.representedObject = id
            pause.indentationLevel = 1
            let open = add(menu, "Open in the browser", #selector(openVideo(_:)))
            open.representedObject = id
            open.indentationLevel = 1
        }
        let paused = s.pausedJobs.compactMap { j -> (String, String)? in
            guard let id = j["id"] as? String, validJobId(id) else { return nil }
            return (id, shortTitle(j["title"] as? String))
        }
        if !paused.isEmpty {
            if any { menu.addItem(.separator()) }
            any = true
            let head = NSMenuItem(title: "Paused videos", action: nil, keyEquivalent: "")
            head.isEnabled = false
            menu.addItem(head)
            for (id, title) in paused {
                let r = add(menu, "Resume “\(title)”", #selector(resumeVideo(_:)))
                r.representedObject = id
                r.indentationLevel = 1
            }
        }
        return any
    }

    func info(_ menu: NSMenu, _ text: String) {
        let m = NSMenuItem(title: text, action: nil, keyEquivalent: "")
        m.isEnabled = false
        m.indentationLevel = 1
        menu.addItem(m)
    }

    /// The runner reads these request files every 2 s (SUBS_CONTROL).
    func askRunner(_ what: String, _ id: String) {
        guard validJobId(id), runner.running else { return }
        try? Paths.fm.createDirectory(at: Paths.control, withIntermediateDirectories: true)
        Paths.fm.createFile(atPath: Paths.control.appendingPathComponent("\(what)-\(id)").path, contents: nil)
    }

    @objc func pauseVideo(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        askRunner("pause", id)
    }

    @objc func resumeVideo(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        askRunner("resume", id)
    }

    @objc func openVideo(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, validJobId(id),
              let u = URL(string: Settings.base + "/video/#/job/" + id) else { return }
        NSWorkspace.shared.open(u)
    }

    @discardableResult
    func add(_ menu: NSMenu, _ title: String, _ sel: Selector, key: String = "") -> NSMenuItem {
        let m = NSMenuItem(title: title, action: sel, keyEquivalent: key)
        m.target = self
        menu.addItem(m)
        return m
    }

    @objc func showLog() { logWindow.show() }

    @objc func openSite() {
        if let u = URL(string: Settings.base + "/video/") { NSWorkspace.shared.open(u) }
    }

    func chooseFolder(_ message: String, _ current: String) -> String? {
        let p = NSOpenPanel()
        p.canChooseDirectories = true
        p.canChooseFiles = false
        p.canCreateDirectories = true
        p.allowsMultipleSelection = false
        p.message = message
        p.directoryURL = URL(fileURLWithPath: current)
        NSApp.activate(ignoringOtherApps: true)
        return p.runModal() == .OK ? p.url?.path : nil
    }

    @objc func checkNow() { runner.checkNow() }

    /// What the stage cache holds: from the runner while it runs (it measures once a minute), else measured here.
    func cacheNow() -> (Int64, Int) {
        if runner.running, let s = RunnerStatus.read(), Date().timeIntervalSince1970 - s.at < 15,
           let b = s.cacheBytes, let n = s.cacheJobs { return (b, n) }
        return JobCache.measure()
    }

    @objc func clearCache() {
        let (bytes, jobs) = cacheNow()
        let a = NSAlert()
        a.messageText = "Clear the cached jobs?"
        a.informativeText = "This deletes what this Mac kept for \(jobs) job\(jobs == 1 ? "" : "s") (\(JobCache.words(bytes))): the videos, the sound, the English and the finished videos' working copies. Nothing on the website is deleted, and the finished videos folder is not touched.\n\nA job that is being worked on right now is kept. If you go back to an earlier step of a cleared job, this Mac gets its video again first, which can take a while."
        a.addButton(withTitle: "Clear")
        a.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        guard a.runModal() == .alertFirstButtonReturn else { return }
        if runner.running {
            // The runner knows which job is running: it clears the rest within 2 s.
            Paths.fm.createFile(atPath: Paths.work.appendingPathComponent("clear-cache.request").path, contents: nil)
        } else {
            for d in JobCache.folders() { try? Paths.fm.removeItem(at: d) }
        }
    }

    @objc func chooseRecordings() {
        guard let f = chooseFolder("Choose the folder the service recordings are saved in", Settings.recordings) else { return }
        Settings.recordings = f
        runner.restart()
    }

    @objc func chooseOutput() {
        guard let f = chooseFolder("Choose where the finished videos go", Settings.output) else { return }
        Settings.output = f
        runner.restart()
    }

    @objc func setKey() {
        let a = NSAlert()
        a.messageText = "Set the runner key"
        a.informativeText = "On the website's setup page (Subtitle Studio › Set up the church computer), choose “Create a runner key”, copy it and paste it here. It is kept in this Mac's login keychain."
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.placeholderString = "name.long-key"
        a.accessoryView = field
        a.addButton(withTitle: "Save")
        a.addButton(withTitle: "Cancel")
        a.window.initialFirstResponder = field
        NSApp.activate(ignoringOtherApps: true)
        guard a.runModal() == .alertFirstButtonReturn else { return }
        let key = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        field.stringValue = ""
        guard key.range(of: keyPattern, options: .regularExpression) != nil else {
            alert("That does not look like a runner key", "It is a name, a dot, then a long string. Copy it again from the website.")
            return
        }
        let name = String(key.split(separator: ".", maxSplits: 1)[0])
        // security -i reads its command from stdin: the key is never in any process's arguments.
        // The key and name hold only letters, digits, '-', '_' and '.', so nothing needs quoting.
        _ = run("/usr/bin/security", ["-i"], stdin: "add-generic-password -U -s \(keychainService) -a \(name) -w \(key)\n")
        guard haveKey(name) else {
            alert("The key could not be saved", "The login keychain refused it. Is the Mac unlocked?")
            return
        }
        Settings.name = name
        runner.restart()
    }

    func alert(_ title: String, _ text: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = text
        NSApp.activate(ignoringOtherApps: true)
        a.runModal()
    }

    @objc func toggleLogin() {
        let s = SMAppService.mainApp
        do {
            if s.status == .enabled { try s.unregister() } else { try s.register() }
        } catch {
            alert("Could not change Start at login", "\(error.localizedDescription)\nYou can add Subtitle Studio in System Settings › General › Login Items.")
        }
        if s.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
    }

    @objc func togglePause() { runner.setPaused(!Settings.paused) }

    /// Restarts the runner: a stage in progress stops and is picked up again with the new choice.
    @objc func useWhisper() { setAsr("local") }
    @objc func useAzure() { setAsr("azure") }
    func setAsr(_ v: String) {
        guard Settings.asr != v else { return }
        Settings.asr = v
        runner.restart()
    }

    @objc func quit() { NSApp.terminate(nil) }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()

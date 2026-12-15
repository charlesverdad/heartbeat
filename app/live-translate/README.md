# Live translation (app/live-translate)

Live sermon captions for the room: English speech → Vietnamese (more languages later), shown on phones and
on FreeShow outputs. Design and decisions: [youtube/live-translation/](../../youtube/live-translation/design.md).

```
desk aux / webcam mic ─► operator page (Chrome on the FreeShow Mac mini)
                           │  Azure Speech SDK, 10-minute token from /api/token (Access, daily cap)
                           ▼
                     Azure Speech Translation (en → vi, interim + final, Semantic segmentation)
                           │  each settled sentence → /api/correct (Access, daily cap)
                           ▼
                     Azure OpenAI gpt-4.1-mini: fix mishearings, "Ngài", Bible wording; split long parts
                           │
                           ▼  WebSocket /ws/pub/<room> (Access)
                     Durable Object "ChannelRoom" (one per fixed room name, hibernating sockets)
                           │
          ┌────────────────┴────────────────┐
          ▼                                 ▼
   phones /<room> → /c/<room>        FreeShow Website item /o/<room>
```

- **No Azure key on any machine.** The Worker holds `AZURE_SPEECH_KEY` / `AZURE_OPENAI_KEY` (wrangler secrets)
  and hands the browser 10-minute speech tokens.
- **No long-lived Worker requests.** Audio goes browser → Azure directly. Viewers hold hibernatable WebSockets on a
  Durable Object, which has no wall-clock limit and costs nothing while idle.
- **Cloudflare Access** guards `/operator`, `/api/*` and `/ws/pub/*` (the reusable "Allow heartbeat domain" policy).
  The Worker verifies the Access JWT as well, and fails closed if it is not configured.
- **Fixed rooms** (`ROOMS` in wrangler.jsonc): the overlay link and phone QR never change. Add a campus there.
- **Viewer pages are public**: captions are of a public sermon. "Hide from screens" stops anything being stored or
  sent (e.g. a private prayer time).
- **Guardrails**: the page stops itself after 3 h or 20 min of no speech; the Worker caps speech at 240 min and AI
  corrections at 2000 per Sydney day (`SPEECH_DAILY_MINUTES`, `LLM_DAILY_CALLS`); no AI call for under 3 words; an
  Azure monthly budget emails the subscription Owners. Every session's usage and cost is stored (Budget Durable
  Object) and shown on the operator page.

- **Correction** (gpt-5.4-mini, prompt in `src/correct.mjs`): fixes mishearings only by sound-alike, keeps names as names,
  and may drop a line it cannot make sense of (music, crowd); dropped lines stay in the operator's transcript. Short
  fragments are held up to 4 s and joined onto the next sentence first. The operator's **Notes for the AI** (the occasion,
  the speaker and the topic) go with every correction.
- **Church rules and glossaries**: the prompt carries the same rules as the offline subtitle pipelines ("Pastor" only for
  Pastor Josh, Scripture in each language's Bible, Christian Farsi vocabulary…) and the glossaries in
  `youtube/zh_subs/glossary_{vi,fa,zh}.json`, bundled by `build.mjs`. Change a term there and redeploy.
- **Review log**: every corrected line (raw Azure and AI versions) is kept; `GET /api/lines?since=<ms>` (Access).
  Replay a night's lines through prompt/model variants with `test/bench/replay.mjs` (see its header).

- **Pauses with nobody watching**: 45 s after the last phone or FreeShow overlay disconnects, the operator page
  closes the Azure recognizer (no spend) and reopens it when one connects. "Caption anyway" overrides it.

- **Zoom and online courses**: choose *Another app or tab* as the input to translate a Zoom meeting's sound, and paste
  the meeting's caption API token under *Zoom captions* to show the translation inside Zoom (relayed by `/api/zoom`).
  Use the `online` room. Steps in the guide (`/guide#zoom`).

- **Two languages from the front** (e.g. English and Vietnamese at a funeral): *Languages to offer › Who speaks at the
  front › English and <first language>*. Azure detects each sentence's language (continuous language ID over English
  and the first ticked language) from the room's normal input. Phones show every line in the reader's language (a
  sentence in that language as said, the rest translated). The projector/livestream overlay shows each line in the
  language it was not spoken in (a line carries `src`, so the FreeShow overlay link does not change; `pair=0` turns
  this off), with what was said underneath when "English underneath" is on. The custom English speech model is not
  used while detecting (the phrase list still is), and lines in the other language skip the AI correction. The
  Sunday console switches it back to English only 36 hours after it was chosen. Advanced › Zoom › Two-way is the
  same setting, plus the Zoom-window capture for headphones.

A guide for the FreeShow side, with screenshots, is served at `/guide`. Each room has an importable FreeShow overlay at
`/freeshow/<room>.fsoverlay` (Import → More options → Overlay); it takes the same options as `/o/<room>`.

## Sunday use (operator)

1. On the FreeShow Mac mini, open `https://live-translate.heartbeatchurch.com.au/operator` in Chrome and sign in with a
   heartbeatchurch.com.au email (one-time PIN).
2. Choose the **Audio input**. Keep **Boost a quiet input** on (Settings) unless the level bar is often red: the USB interface carrying the desk aux, or a webcam's microphone. The page remembers
   it (by name, so a replug that changes the device id still finds it). The level bar should move when the pastor speaks.
3. Press **Start captions**. Use **Hide from screens** for anything that should not be captioned.
4. Copy the **FreeShow overlay** link into a Website item on an overlay (once; the link stays the same). Put the
   **phone** QR on a welcome slide.

### Remote control from a phone

The operator page stays open on the computer (it keeps the microphone and Azure). From a phone, open
`/operator/remote` (or **••• → Control from your phone** for a QR code), sign in the same way, and pick the room.
The phone can start and stop captions, hide them from screens, caption anyway, change the input volume and clear the
transcript; the operator page shows each press and who made it. Start from the phone cannot open Chrome's share
picker, so a two-way Zoom-window setup or "another app or tab" input must be started on the computer.

Start asks whether to clear lines from earlier (the transcript, and what phones and screens still show) when there are any.

Overlay options (URL query): `lang=vi`, `lines=2`, `size=48`, `align=center|left|right`, `pos=bottom|top`,
`interim=0|1`, `en=1` (English underneath), `hold=12` (seconds before fading), `color=ffffff`, `bg=1` (dark box).

## Develop

```bash
cd app/live-translate
npm install
npm test                       # unit tests (protocol, Access JWT, helpers)
npm run dev                    # dev.sh: keys from the environment (direnv reads the keychain; never disk or argv),
                               # wrangler dev on :8794 with Access bypassed (DEV_NO_ACCESS=1)
node test/smoke.mjs            # end-to-end against the dev server (pub/sub, history, hide, takeover, guards)
```

**Local development keys.** The repo's `.envrc` exports `AZURE_SPEECH_KEY`, `AZURE_OPENAI_KEY` and
`AZURE_OPENAI_ENDPOINT` from the keychain items `heartbeat-live-translate-{speech-key,openai-key,openai-endpoint}`.
Copy them from Terraform once (through `security -i` on stdin, so a key never appears in a command line), then
`direnv allow`:

```bash
cd terraform/live-translate
for p in speech_key:speech-key openai_key:openai-key openai_endpoint:openai-endpoint; do
  v=$(tofu output -raw "${p%%:*}") && printf 'add-generic-password -U -a "%s" -s "heartbeat-live-translate-%s" -w "%s"\n' \
    "$USER" "${p#*:}" "$v" | security -i >/dev/null
done; unset v
```

After rotating a key in Terraform, run it again.

**Test with a recorded sermon instead of a microphone.** Chrome can use a WAV file as a fake microphone. On macOS
the audio service has to run in-process to read the file:

```bash
ffmpeg -ss 3900 -t 240 -i sermon.mp4 -vn -ac 1 -ar 48000 -c:a pcm_s16le sermon.wav
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir=/tmp/lt-chrome \
  --use-fake-ui-for-media-stream --use-fake-device-for-media-stream \
  --use-file-for-fake-audio-capture=$PWD/sermon.wav \
  --disable-features=AudioServiceOutOfProcess,AudioServiceSandbox http://localhost:8794/operator
```

FreeShow (Electron) accepts the same switches. Add `--use-file-for-fake-video-capture=sermon.mjpeg` and the sermon
shows up as a camera under Media › Inputs. Set `FS_MOCK_STORE_PATH` to a throwaway folder, with a `config.json` whose
`dataPath` points somewhere disposable, so the test cannot touch real shows.

## Deploy

Infrastructure is in [terraform/live-translate](../../terraform/live-translate): the Azure Speech resource, the Access
application, and the custom domain (`attach_domain`, flip on after the first deploy).

```bash
app/live-translate/deploy.sh --secret   # first time: also pipes the Azure key from tofu into `wrangler secret put`
app/live-translate/deploy.sh            # later deploys
```

Then set `attach_domain = true` in `terraform/live-translate/prod.tfvars` and apply.

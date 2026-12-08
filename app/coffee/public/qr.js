// QR codes for the "order by phone" poster (qrcode-generator, MIT, vendored so it works offline).

import qrcode from './vendor/qrcode.mjs';

// An SVG string: one path, crisp at any size. ASCII input only (it's a URL).
export function qrSVG(text, { ecc = 'M', margin = 2, label = 'QR code' } = {}) {
	const qr = qrcode(0, ecc);
	qr.addData(text);
	qr.make();
	const n = qr.getModuleCount();
	let d = '';
	for (let r = 0; r < n; r++) {
		for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + margin},${r + margin}h1v1h-1z`;
	}
	const size = n + margin * 2;
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="${String(label).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

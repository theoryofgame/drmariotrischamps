// Saves a frame log the server sent back (['frameLog', slot, filename, base64 gzip] -- see
// modules/DrMarioFrameLog.js) as a file download. Shared by speed_admin.js/practice_admin.js.
// Replay it with: node scripts/drmario_replay.js <file>
export function saveFrameLog(filename, base64) {
	const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
	const url = URL.createObjectURL(
		new Blob([bytes], { type: 'application/gzip' })
	);
	const link = document.createElement('a');
	link.href = url;
	link.download = filename;
	document.body.appendChild(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 10000);
}

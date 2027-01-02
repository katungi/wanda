// Renders the sounds of Wanda's first launch into native/crates/app/src/onboarding/media: cues of ruido (MIT, see
// NOTICE.txt), which a page would synthesize as they play, kept here as files because the app has no Web Audio. Needs
// Node and a folder outside the repository with the two packages:
//
//   npm install --prefix <folder> @anaarsonist/ruido@0.2.10 node-web-audio-api@2.3.0
//   node port/tools/generate/onboarding-sounds.mjs <folder>
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RATE = 44100;
/** Each file, its cue and how much the cue makes of itself. */
const SOUNDS = [
	['star', 'notify', 'subtle'],
	['advance', 'tap', 'normal'],
	['back', 'tap', 'subtle'],
	['press', 'select', 'normal'],
	['release', 'select', 'subtle'],
	['done', 'success', 'subtle'],
	['reveal', 'open', 'subtle'],
];

/** One channel of samples as a 16 bit WAV file. */
function wav(samples) {
	const file = Buffer.alloc(44 + samples.length * 2);
	file.write('RIFF', 0);
	file.writeUInt32LE(36 + samples.length * 2, 4);
	file.write('WAVEfmt ', 8);
	file.writeUInt32LE(16, 16);
	file.writeUInt16LE(1, 20);
	file.writeUInt16LE(1, 22);
	file.writeUInt32LE(RATE, 24);
	file.writeUInt32LE(RATE * 2, 28);
	file.writeUInt16LE(2, 32);
	file.writeUInt16LE(16, 34);
	file.write('data', 36);
	file.writeUInt32LE(samples.length * 2, 40);
	samples.forEach((sample, index) => file.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), 44 + index * 2));
	return file;
}

/** The samples without the silence after the last audible one. */
function trimmed(samples) {
	let end = samples.length;
	while (end > 1 && Math.abs(samples[end - 1]) < 1 / 32768) {
		end--;
	}
	return samples.subarray(0, end);
}

if (!process.argv[2]) {
	console.error('usage: node port/tools/generate/onboarding-sounds.mjs <folder with the packages>');
	process.exit(1);
}
const folder = resolve(process.argv[2]);
const audio = await import(pathToFileURL(createRequire(join(folder, 'x.js')).resolve('node-web-audio-api')));
globalThis.OfflineAudioContext = audio.OfflineAudioContext ?? audio.default.OfflineAudioContext;
const ruido = join(folder, 'node_modules/@anaarsonist/ruido/dist');
const { renderToBuffer } = await import(pathToFileURL(join(ruido, 'index.js')));
const { plastic } = await import(pathToFileURL(join(ruido, 'themes.js')));
const media = join(dirname(fileURLToPath(import.meta.url)), '../../../native/crates/app/src/onboarding/media');
for (const [name, cue, emphasis] of SOUNDS) {
	const rendered = await renderToBuffer(cue, { theme: plastic, emphasis, seed: 1, sampleRate: RATE });
	const samples = trimmed(rendered.getChannelData(0));
	writeFileSync(join(media, `${name}.wav`), wav(samples));
	const peak = samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
	console.log(`${name}.wav: ${cue}, ${emphasis}, ${Math.round(samples.length / RATE * 1000)} ms, peak ${peak.toFixed(3)}`);
}
// The audio library keeps a thread of its own.
process.exit(0);

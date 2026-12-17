// The receiver's logic without the page: what each WebSocket message changes, the frame header, the socket address
// and the texts. In the browser it is `ReceiverCore`, in Node `require` returns it.
(function (root) {
	'use strict';

	const NAMESPACE = 'urn:x-cast:com.app.tv.screen.mirror';
	const SCREENS = ['idle', 'mirror', 'photo', 'video', 'camera'];
	const STRINGS = {
		en: {
			title: 'Ready to cast',
			subtitle: 'Your TV is connected. Pick what to show on your iPhone.',
			connected: 'Connected to iPhone',
			connecting: 'Connecting to iPhone…'
		}
	};

	// The texts in the TV's language, English when it has none.
	function strings(language) {
		return STRINGS[String(language || '').split('-')[0].toLowerCase()] || STRINGS.en;
	}

	// `screen` is what is on the TV; `media` is the last photo or video sent for it.
	function initialState() {
		return { connected: false, screen: 'idle', config: null, media: null, playback: null, volume: 1 };
	}

	function reduce(state, message) {
		switch (message && message.type) {
			case 'hello':
				return { ...state, connected: true };
			case 'mode': {
				if (!SCREENS.includes(message.mode) || message.mode === state.screen) {
					return state;
				}
				return { ...state, screen: message.mode, media: null, playback: null };
			}
			case 'config':
				return { ...state, config: message };
			case 'photo':
				return message.url ? { ...state, media: { kind: 'photo', url: message.url, index: message.index, count: message.count } } : state;
			case 'video':
				return message.url ? { ...state, media: { kind: 'video', url: message.url }, playback: null } : state;
			case 'youtube':
				return isVideoID(message.id) ? { ...state, media: { kind: 'youtube', id: message.id }, playback: null } : state;
			case 'playback': {
				if (message.state !== 'play' && message.state !== 'pause') {
					return state;
				}
				const position = typeof message.position === 'number' ? message.position : null;
				return { ...state, playback: { playing: message.state === 'play', position } };
			}
			case 'volume':
				return typeof message.value === 'number' ? { ...state, volume: Math.min(1, Math.max(0, message.value)) } : state;
			default:
				return state;
		}
	}

	// The id of a YouTube video: 11 letters, digits, `-` or `_`.
	function isVideoID(id) {
		return /^[A-Za-z0-9_-]{11}$/.test(String(id));
	}

	// What the iPhone's remote is told while a video is on the TV.
	function statusMessage(playing, position, duration) {
		const seconds = (value) => (isFinite(value) && value > 0 ? value : 0);
		return { type: 'status', state: playing ? 'play' : 'pause', position: seconds(position), duration: seconds(duration) };
	}

	// A binary message: [kind][flags, bit 0 = key][UInt32 BE ms][payload]; kind 1 is H.264 Annex B (`video`), kind 2
	// AAC in ADTS (`audio`). `null` for anything else.
	function parseFrame(data) {
		if (data.length < 6 || (data[0] !== 1 && data[0] !== 2)) {
			return null;
		}
		const frame = {
			isKeyFrame: (data[1] & 1) === 1,
			timestamp: new DataView(data.buffer, data.byteOffset + 2, 4).getUint32(0)
		};
		frame[data[0] === 1 ? 'video' : 'audio'] = data.subarray(6);
		return frame;
	}

	// What the video player is made for: a new one is needed only when this changes, not on a turn of the picture.
	function streamKey(config) {
		return config ? `${config.width}x${config.height} ${config.quality}` : '';
	}

	// Degrees clockwise the picture is turned by: 0, 90, 180 or 270.
	function rotation(config) {
		const degrees = config && Number(config.rotation);
		return [90, 180, 270].includes(degrees) ? degrees : 0;
	}

	// The picture's size as shown, after the turn.
	function shownSize(width, height, degrees) {
		return degrees === 90 || degrees === 270 ? { width: height, height: width } : { width, height };
	}

	// Milliseconds of sound in ADTS frames: 1024 samples each, at the rate of the first header.
	function adtsDuration(data) {
		const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
		let offset = 0;
		let frames = 0;
		let rate = 0;
		while (offset + 7 <= data.length && data[offset] === 0xff && (data[offset + 1] & 0xf0) === 0xf0) {
			rate = rate || rates[(data[offset + 2] >> 2) & 0x0f] || 44100;
			const length = ((data[offset + 3] & 0x03) << 11) | (data[offset + 4] << 3) | (data[offset + 5] >> 5);
			if (length < 7) {
				break;
			}
			frames += 1;
			offset += length;
		}
		return rate ? frames * 1024 * 1000 / rate : 0;
	}

	// In a browser: `?ws=`, else the page's port + 1. A Cast receiver is hosted elsewhere and waits for the sender.
	function socketAddress(location, isCast) {
		const address = new URLSearchParams(location.search).get('ws');
		if (address || isCast) {
			return address;
		}
		return `ws://${location.hostname}:${(parseInt(location.port, 10) || 80) + 1}/`;
	}

	// The sender's addresses from its `connect` message, `null` for anything else.
	function castAddresses(data) {
		let message = data;
		if (typeof data === 'string') {
			try {
				message = JSON.parse(data);
			} catch {
				return null;
			}
		}
		return message && message.type === 'connect' && message.ws ? { ws: message.ws, http: message.http || null } : null;
	}

	// Cast devices and TVs with Cast built in name themselves CrKey.
	function isCastReceiver(userAgent, search) {
		return /CrKey/.test(userAgent) || new URLSearchParams(search).has('cast');
	}

	// A refused autoplay is a NotAllowedError; an AbortError is a play() that a pause() cut short.
	function isAutoplayRefusal(error) {
		return Boolean(error) && error.name === 'NotAllowedError';
	}

	function mediaURL(url, base) {
		return new URL(url, base).href;
	}

	function formatTime(seconds) {
		const total = Math.max(0, Math.floor(seconds || 0));
		const hours = Math.floor(total / 3600);
		const minutes = Math.floor(total / 60) % 60;
		const rest = String(total % 60).padStart(2, '0');
		return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
	}

	const api = {
		NAMESPACE, strings, initialState, reduce, parseFrame, streamKey, rotation, shownSize, adtsDuration, socketAddress,
		castAddresses, isCastReceiver, mediaURL, formatTime, isVideoID, statusMessage, isAutoplayRefusal
	};
	if (typeof module === 'object' && module.exports) {
		module.exports = api;
	} else {
		root.ReceiverCore = api;
	}
})(this);

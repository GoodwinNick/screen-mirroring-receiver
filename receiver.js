// The page: the WebSocket to the iPhone, the players and the Cast Receiver SDK.
(function () {
	'use strict';

	const core = window.ReceiverCore;
	const MAX_LAG = 0.5;
	const MAX_SOUND_QUEUE = 100;
	const OSD_TIME = 3000;
	const element = (id) => document.getElementById(id);
	const mirror = element('mirror');
	const backdrop = element('backdrop');
	const photo = element('photo');
	const clip = element('clip');
	const isCast = core.isCastReceiver(navigator.userAgent, location.search);
	const texts = core.strings(navigator.language);

	let state = core.initialState();
	let socket = null;
	let socketURL = core.socketAddress(location, isCast);
	let mediaBase = location.href;
	const sound = element('sound');
	let muxer = null;
	let soundMuxer = null;
	let soundReady = false;
	let soundQueue = [];
	let soundErrorSent = false;
	let soundPacketSeen = false;
	let soundPlayLogged = false;
	let lastTimestamp = null;
	let shownMedia = null;
	let shownPlayback = null;
	let osdTimer = null;
	let frames = 0;
	let bytes = 0;
	const youtubeBox = element('youtube');
	let youtube = null;
	let youtubeReady = false;
	let youtubeAPI = null;

	function resetMuxer() {
		if (muxer) {
			muxer.destroy();
			muxer = null;
		}
		muxer = new JMuxer({ node: mirror, mode: 'video', flushingTime: 0, fps: 30, maxDelay: 500, debug: false });
		lastTimestamp = null;
		resetSound();
	}

	// The sound has a player of its own: a pause in the sound (silence, the switch off) does not stop the picture.
	function resetSound() {
		soundErrorSent = false;
		soundPacketSeen = false;
		soundPlayLogged = false;
		soundReady = false;
		soundQueue = [];
		if (soundMuxer) {
			soundMuxer.destroy();
			soundMuxer = null;
		}
	}

	function log(text) {
		sendBack({ type: 'log', text });
	}

	// The player makes its buffer when the first packet is fed, but only if its media source is already open, and that
	// happens a moment after the player is made. Packets that come earlier wait here.
	function startSound() {
		const made = new JMuxer({
			node: sound, mode: 'audio', flushingTime: 0, maxDelay: 500, debug: false,
			onReady: () => {
				if (soundMuxer === made) {
					soundReady = true;
					soundQueue.splice(0).forEach(feedSound);
					log('sound: media source open');
				}
			}
		});
		soundMuxer = made;
		soundReady = false;
		soundQueue = [];
		log('sound: muxer created');
	}

	function feedSound(data) {
		soundMuxer.feed({ audio: data, duration: core.adtsDuration(data) });
		keepLive(sound);
	}

	function onSound(data) {
		if (!soundPacketSeen) {
			soundPacketSeen = true;
			log(`sound: first packet, ${data.length} bytes`);
		}
		if (!soundMuxer) {
			startSound();
		}
		if (!soundReady) {
			soundQueue.push(data);
			if (soundQueue.length > MAX_SOUND_QUEUE) {
				soundQueue.shift();
			}
			return;
		}
		feedSound(data);
	}

	// Turns the picture as the iPhone is turned; the backdrop follows the shown shape.
	function applyRotation() {
		const degrees = core.rotation(state.config);
		mirror.classList.toggle('sideways', degrees === 90 || degrees === 270);
		mirror.style.setProperty('--turn', `${degrees}deg`);
	}

	// Shows the OSD for 3 seconds: the photo's number, or the video's progress.
	function showOSD(id) {
		clearTimeout(osdTimer);
		element('counter').classList.remove('visible');
		element('progress').classList.remove('visible');
		element(id).classList.add('visible');
		osdTimer = setTimeout(() => element(id).classList.remove('visible'), OSD_TIME);
	}

	function play(video) {
		// A browser may refuse to start a video with sound on its own: then it starts muted.
		video.play().catch((error) => {
			if (!core.isAutoplayRefusal(error)) {
				return;
			}
			video.muted = true;
			video.play().catch(() => {});
		});
	}

	function sendBack(message) {
		if (socket && socket.readyState === WebSocket.OPEN) {
			socket.send(JSON.stringify(message));
		}
	}

	// YouTube is played only by its own embedded player (the IFrame API), loaded on the first such video.
	function loadYouTubeAPI() {
		youtubeAPI = youtubeAPI || new Promise((resolve) => {
			window.onYouTubeIframeAPIReady = resolve;
			const script = document.createElement('script');
			script.src = 'https://www.youtube.com/iframe_api';
			script.onerror = () => {
				youtubeAPI = null;
				sendBack({ type: 'error' });
			};
			document.head.appendChild(script);
		});
		return youtubeAPI;
	}

	function removeYouTube() {
		if (youtube) {
			youtube.destroy();
			youtube = null;
		}
		youtubeReady = false;
		youtubeBox.hidden = true;
		youtubeBox.textContent = '';
	}

	function showYouTube(media) {
		youtubeBox.hidden = false;
		loadYouTubeAPI().then(() => {
			// Another video or none may have been sent while the API was loading.
			if (media !== shownMedia) {
				return;
			}
			const target = youtubeBox.appendChild(document.createElement('div'));
			youtube = new window.YT.Player(target, {
				videoId: media.id,
				playerVars: { autoplay: 1, controls: 0, rel: 0, playsinline: 1 },
				events: {
					onReady: () => {
						youtubeReady = true;
						youtube.setVolume(state.volume * 100);
						youtube.playVideo();
						shownPlayback = null;
						applyPlayback();
						// A browser may refuse to start a video with sound on its own: then it starts muted.
						setTimeout(() => {
							if (youtubeReady && !(shownPlayback && !shownPlayback.playing) && youtube.getPlayerState() === window.YT.PlayerState.UNSTARTED) {
								youtube.mute();
								youtube.playVideo();
							}
						}, 2000);
					},
					// The owner does not allow embedding, or the video is gone.
					onError: () => sendBack({ type: 'error' })
				}
			});
		});
	}

	// The iPhone's remote follows the video.
	function sendStatus() {
		const kind = shownMedia && shownMedia.kind;
		if (kind === 'video') {
			sendBack(core.statusMessage(!clip.paused, clip.currentTime, clip.duration));
		} else if (kind === 'youtube' && youtubeReady) {
			const playing = youtube.getPlayerState() === window.YT.PlayerState.PLAYING;
			sendBack(core.statusMessage(playing, youtube.getCurrentTime(), youtube.getDuration()));
			showProgress(youtube.getCurrentTime(), youtube.getDuration());
		}
	}

	function showMedia() {
		if (state.media === shownMedia) {
			return;
		}
		shownMedia = state.media;
		removeYouTube();
		if (!shownMedia || shownMedia.kind !== 'video') {
			clip.pause();
			clip.removeAttribute('src');
			clip.load();
		}
		if (!shownMedia) {
			photo.removeAttribute('src');
			element('photo-backdrop').removeAttribute('src');
			return;
		}
		if (shownMedia.kind === 'youtube') {
			showYouTube(shownMedia);
			return;
		}
		const url = core.mediaURL(shownMedia.url, mediaBase);
		if (shownMedia.kind === 'photo') {
			photo.src = url;
			element('photo-backdrop').src = url;
			element('counter').textContent = shownMedia.count ? `${shownMedia.index} / ${shownMedia.count}` : '';
			if (shownMedia.count) {
				showOSD('counter');
			}
		} else {
			clip.muted = false;
			clip.src = url;
			play(clip);
		}
	}

	function showProgress(position, length) {
		const duration = isFinite(length) ? length : 0;
		element('elapsed').textContent = core.formatTime(position);
		element('duration').textContent = core.formatTime(duration);
		element('played').style.width = `${duration ? position / duration * 100 : 0}%`;
	}

	function updateProgress() {
		showProgress(clip.currentTime, clip.duration);
	}

	function applyPlayback() {
		// A YouTube player that is not ready yet takes the playback when it is.
		const isYouTube = Boolean(shownMedia) && shownMedia.kind === 'youtube';
		if (state.playback === shownPlayback || (isYouTube && !youtubeReady)) {
			return;
		}
		shownPlayback = state.playback;
		element('pause').classList.remove('visible');
		if (!shownPlayback) {
			return;
		}
		const position = shownPlayback.position;
		if (position !== null) {
			if (isYouTube) {
				youtube.seekTo(position, true);
			} else {
				clip.currentTime = position;
			}
		}
		if (shownPlayback.playing) {
			if (isYouTube) {
				youtube.playVideo();
			} else {
				play(clip);
			}
		} else {
			if (isYouTube) {
				youtube.pauseVideo();
			} else {
				clip.pause();
			}
			element('pause').classList.add('visible');
			setTimeout(() => element('pause').classList.remove('visible'), OSD_TIME);
		}
		if (isYouTube) {
			showProgress(position === null ? youtube.getCurrentTime() : position, youtube.getDuration());
		} else {
			updateProgress();
		}
		showOSD('progress');
	}

	function render() {
		document.body.dataset.screen = state.connected ? state.screen : 'idle';
		document.body.classList.toggle('connected', state.connected);
		element('connection').textContent = state.connected ? texts.connected : texts.connecting;
		showMedia();
		clip.volume = state.volume;
		if (youtubeReady) {
			youtube.setVolume(state.volume * 100);
		}
		applyPlayback();
	}

	function onMessage(event) {
		if (typeof event.data !== 'string') {
			onFrame(new Uint8Array(event.data));
			return;
		}
		let message;
		try {
			message = JSON.parse(event.data);
		} catch {
			return;
		}
		const previous = state;
		state = core.reduce(state, message);
		if (core.streamKey(state.config) !== core.streamKey(previous.config)) {
			resetMuxer();
		}
		if (state.screen !== previous.screen) {
			resetSound();
		}
		applyRotation();
		render();
	}

	function onFrame(data) {
		const frame = core.parseFrame(data);
		if (!frame) {
			return;
		}
		if (frame.audio) {
			onSound(frame.audio);
			return;
		}
		if (!muxer) {
			resetMuxer();
		}
		const duration = lastTimestamp === null ? 33 : Math.max(1, frame.timestamp - lastTimestamp);
		lastTimestamp = frame.timestamp;
		muxer.feed({ video: frame.video, duration });
		frames += 1;
		bytes += data.length;
		keepLive(mirror);
	}

	// Plays at the live edge: when the buffer runs ahead of playback, jump to its end.
	function keepLive(player) {
		const buffered = player.buffered;
		if (buffered.length && buffered.end(buffered.length - 1) - player.currentTime > MAX_LAG) {
			player.currentTime = buffered.end(buffered.length - 1) - 0.05;
		}
		if (player.paused) {
			const started = player.play();
			if (player === sound && !soundPlayLogged) {
				soundPlayLogged = true;
				started.then(() => log('sound: play() resolved'), () => {});
			}
			started.catch((error) => {
				// A new player taking the element over cuts the call short; the next packet calls again.
				if (error && error.name === 'AbortError') {
					return;
				}
				// Once for every start of the sound: the call comes with each of its packets.
				if (player === sound && !soundErrorSent) {
					soundErrorSent = true;
					sendBack({ type: 'log', text: `sound play() refused: ${error && error.name}: ${error && error.message}` });
				}
			});
		}
	}

	// A portrait picture gets itself, blurred, on both sides. A tiny canvas is cheap and blurry on its own.
	function drawBackdrop() {
		const showsStream = document.body.dataset.screen === 'mirror' || document.body.dataset.screen === 'camera';
		const degrees = core.rotation(state.config);
		const shown = core.shownSize(mirror.videoWidth, mirror.videoHeight, degrees);
		const isPortrait = showsStream && shown.height > shown.width;
		backdrop.hidden = !isPortrait;
		backdrop.style.transform = `scale(1.1) rotate(${degrees}deg)`;
		if (isPortrait) {
			backdrop.getContext('2d').drawImage(mirror, 0, 0, backdrop.width, backdrop.height);
		}
	}

	function disconnect() {
		if (socket) {
			socket.onclose = null;
			socket.close();
			socket = null;
		}
		state = core.initialState();
		render();
	}

	function connect() {
		disconnect();
		if (!socketURL) {
			return;
		}
		const next = new WebSocket(socketURL);
		next.binaryType = 'arraybuffer';
		next.onmessage = onMessage;
		next.onclose = () => {
			state = core.initialState();
			render();
			setTimeout(() => {
				if (socket === next) {
					connect();
				}
			}, 1000);
		};
		socket = next;
	}

	function startCast() {
		const script = document.createElement('script');
		script.src = 'https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js';
		script.onload = () => {
			const context = cast.framework.CastReceiverContext.getInstance();
			context.addCustomMessageListener(core.NAMESPACE, (event) => {
				const addresses = core.castAddresses(event.data);
				if (!addresses) {
					return;
				}
				socketURL = addresses.ws;
				mediaBase = addresses.http || mediaBase;
				connect();
			});
			const options = new cast.framework.CastReceiverOptions();
			// The app plays nothing through CAF, so the idle timeout would close it.
			options.disableIdleTimeout = true;
			options.customNamespaces = { [core.NAMESPACE]: cast.framework.system.MessageType.JSON };
			context.start(options);
		};
		document.head.appendChild(script);
	}

	// `?debug`: frames per second, bit rate and how far playback is behind the newest frame, every 2 s.
	function startStats() {
		const view = element('stats');
		view.hidden = false;
		setInterval(() => {
			const buffered = mirror.buffered;
			const lag = buffered.length ? buffered.end(buffered.length - 1) - mirror.currentTime : 0;
			const size = state.config ? `${state.config.width}x${state.config.height} ${state.config.quality}` : '—';
			view.textContent = `${socketURL}\n${state.connected ? 'connected' : 'connecting'}  mode: ${state.screen}  size: ${size}\n` +
				`${(frames / 2).toFixed(1)} fps  ${Math.round(bytes * 4 / 1000)} kbit/s  buffer ${lag.toFixed(2)} s`;
			frames = 0;
			bytes = 0;
		}, 2000);
	}

	element('title').textContent = texts.title;
	element('subtitle').textContent = texts.subtitle;
	// The iPhone says so when the TV cannot play the video.
	clip.addEventListener('error', () => {
		if (clip.getAttribute('src')) {
			log(`video error: code ${clip.error && clip.error.code}, ${clip.error && clip.error.message}, ${clip.getAttribute('src')}`);
			sendBack({ type: 'error' });
		}
	});
	['playing', 'waiting', 'stalled', 'error'].forEach((name) => {
		sound.addEventListener(name, () => {
			const failure = name === 'error' && sound.error ? ` code ${sound.error.code}, ${sound.error.message}` : '';
			log(`sound: ${name}${failure}`);
		});
	});
	// While the sound plays: how much of it is buffered and where playback is.
	setInterval(() => {
		if (!sound.paused && sound.buffered.length) {
			log(`sound: buffered ${sound.buffered.end(sound.buffered.length - 1).toFixed(2)} s, at ${sound.currentTime.toFixed(2)} s`);
		}
	}, 2000);
	// The phone's log tells whether the picture came whole.
	photo.addEventListener('load', () => {
		sendBack({ type: 'log', text: `photo loaded ${photo.naturalWidth}x${photo.naturalHeight}` });
	});
	photo.addEventListener('error', () => {
		if (photo.getAttribute('src')) {
			sendBack({ type: 'log', text: `photo failed ${photo.getAttribute('src')}` });
		}
	});
	clip.addEventListener('timeupdate', updateProgress);
	clip.addEventListener('durationchange', updateProgress);
	setInterval(drawBackdrop, 200);
	setInterval(sendStatus, 1000);
	if (new URLSearchParams(location.search).has('debug')) {
		startStats();
	}
	connect();
	if (isCast) {
		startCast();
	}
})();

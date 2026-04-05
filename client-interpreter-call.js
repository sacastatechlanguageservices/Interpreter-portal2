(function () {
    let activeCallId = null;
    let callListenerUnsubscribe = null;
    let peerConnection = null;
    let localStream = null;
    let clientUiConnected = false;
    let clientNetworkInterval = null;
    let callTimerInterval = null;
    let callStartTime = null;

    function authHeaders(extra = {}) {
    const token =
        sessionStorage.getItem('authToken') ||
        localStorage.getItem('authToken') ||
        '';

    const headers = {
        'X-Portal-Role': 'client',
        ...extra
    };

    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    return headers;
}
    function apiUrl(path) {
        const p = String(path || '').trim();
        if (!p) return '';
        if (/^https?:\/\//i.test(p)) return p;

        const base =
            window.APP_CONFIG?.API_BASE_URL ||
            document.querySelector('meta[name="api-base-url"]')?.content ||
            window.location.origin;

        return `${String(base).replace(/\/+$/, '')}/${p.replace(/^\/+/, '')}`;
    }

    async function ensureRtcConfigLoaded() {
        if (window.rtcConfig?.iceServers?.length) return;

        try {
            const res = await fetch(apiUrl('/api/webrtc-config'), {
                credentials: 'include',
                headers: authHeaders(),
                cache: 'no-store'
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && Array.isArray(data.iceServers) && data.iceServers.length) {
                window.rtcConfig = {
                    iceServers: data.iceServers,
                    iceCandidatePoolSize: Number(data.iceCandidatePoolSize || 10),
                    iceTransportPolicy: data.iceTransportPolicy || 'all'
                };
                return;
            }
        } catch (_) {}

        const appConfig = window.APP_CONFIG || {};
        const turnServers = Array.isArray(appConfig.TURN_SERVERS) ? appConfig.TURN_SERVERS : [];

        window.rtcConfig = {
            iceServers: turnServers.length
                ? turnServers
                : [{ urls: 'stun:stun.l.google.com:19302' }],
            iceCandidatePoolSize: 10
        };
    }

    function configureClientMediaElement(el, { muted = false, showVideo = true } = {}) {
        if (!el) return;

        el.autoplay = true;
        el.playsInline = true;
        el.muted = !!muted;
        el.setAttribute('autoplay', '');
        el.setAttribute('playsinline', '');
        el.setAttribute('webkit-playsinline', '');

        if (showVideo) {
            el.style.display = 'block';
            el.style.width = '';
            el.style.height = '';
            el.style.opacity = '1';
            el.style.pointerEvents = '';
            el.style.position = '';
            el.style.left = '';
            el.style.top = '';
        } else {
            el.style.display = 'block';
            el.style.width = '1px';
            el.style.height = '1px';
            el.style.opacity = '0';
            el.style.pointerEvents = 'none';
            el.style.position = 'absolute';
            el.style.left = '-9999px';
            el.style.top = '0';
        }
    }

    function playConnectionSound() {
        try {
            if (typeof window.playConnectionSound === 'function') {
                window.playConnectionSound();
            }
        } catch (_) {}
    }

    function stopStreamSafely(stream) {
        if (!stream) return;
        try {
            stream.getTracks().forEach(track => track.stop());
        } catch (_) {}
    }

    function closePeerConnectionSafely() {
        if (!peerConnection) return;
        try {
            peerConnection.ontrack = null;
            peerConnection.onconnectionstatechange = null;
            peerConnection.oniceconnectionstatechange = null;
            peerConnection.onicecandidate = null;
            peerConnection.close();
        } catch (_) {}
        peerConnection = null;
    }

    function startCallTimer() {
        const timerEl = document.getElementById('client-call-timer');
        if (!timerEl) return;
        if (callTimerInterval) return;

        if (!callStartTime) callStartTime = Date.now();
        timerEl.innerText = '00:00:00';

        callTimerInterval = setInterval(() => {
            const diff = Math.floor((Date.now() - callStartTime) / 1000);
            const hours = Math.floor(diff / 3600).toString().padStart(2, '0');
            const minutes = Math.floor((diff % 3600) / 60).toString().padStart(2, '0');
            const seconds = (diff % 60).toString().padStart(2, '0');
            timerEl.innerText = `${hours}:${minutes}:${seconds}`;
        }, 1000);
    }

    function stopCallTimer() {
        if (callTimerInterval) {
            clearInterval(callTimerInterval);
            callTimerInterval = null;
        }
        callStartTime = null;

        const timerEl = document.getElementById('client-call-timer');
        if (timerEl) timerEl.innerText = '00:00:00';
    }

    function resetClientPeerConnectionOnly() {
        closePeerConnectionSafely();

        const remoteVideo = document.getElementById('client-remote-video');
        if (remoteVideo) {
            remoteVideo.pause?.();
            remoteVideo.srcObject = null;
        }

        if (clientNetworkInterval) {
            clearInterval(clientNetworkInterval);
            clientNetworkInterval = null;
        }

        clientUiConnected = false;
    }

    function monitorClientNetworkQuality() {
        if (clientNetworkInterval) {
            clearInterval(clientNetworkInterval);
            clientNetworkInterval = null;
        }

        clientNetworkInterval = setInterval(async () => {
            if (!peerConnection) return;
            try {
                await peerConnection.getStats();
            } catch (err) {
                console.warn('Client network monitor warning:', err);
            }
        }, 5000);
    }

    function markClientCallConnected(wantsVideo = true) {
        if (clientUiConnected) return;
        clientUiConnected = true;

        const waitingModal = document.getElementById('client-call-status');
        const videoModal = document.getElementById('client-video-modal');
        const statusMsg = document.getElementById('status-message');
        const localVideo = document.getElementById('client-local-video');
        const remoteVideo = document.getElementById('client-remote-video');

        if (waitingModal) waitingModal.style.display = 'none';
        if (videoModal) videoModal.style.display = 'flex';

        if (localVideo) configureClientMediaElement(localVideo, { muted: true, showVideo: wantsVideo });
        if (remoteVideo) configureClientMediaElement(remoteVideo, { muted: false, showVideo: wantsVideo });

        startCallTimer();
        playConnectionSound();

        if (statusMsg) {
            statusMsg.innerHTML = '<i class="fas fa-check-circle"></i> Connected!';
            statusMsg.style.color = '#27ae60';
        }
    }

    function waitForIceGatheringComplete(pc, timeoutMs = 6000) {
        return new Promise(resolve => {
            if (!pc || pc.iceGatheringState === 'complete') {
                resolve();
                return;
            }

            let done = false;

            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                pc.removeEventListener('icegatheringstatechange', checkState);
                resolve();
            };

            const checkState = () => {
                if (pc.iceGatheringState === 'complete') finish();
            };

            const timer = setTimeout(finish, timeoutMs);
            pc.addEventListener('icegatheringstatechange', checkState);
        });
    }

    async function tryGetUserMediaWithFallbacks(wantsVideo) {
        if (typeof window.tryGetUserMediaWithFallbacks === 'function') {
            return window.tryGetUserMediaWithFallbacks(wantsVideo);
        }

        const audio = {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
        };

        const attempts = wantsVideo
            ? [
                {
                    audio,
                    video: {
                        width: { ideal: 1280 },
                        height: { ideal: 720 },
                        frameRate: { ideal: 24, max: 30 },
                        facingMode: 'user'
                    }
                },
                { audio, video: true }
            ]
            : [{ audio, video: false }];

        let lastError;
        for (const constraints of attempts) {
            try {
                return await navigator.mediaDevices.getUserMedia(constraints);
            } catch (err) {
                lastError = err;
            }
        }
        throw lastError || new Error('Failed to get user media.');
    }

    async function ensureClientLocalStream(wantsVideo) {
        const needsVideo = !!wantsVideo;

        const hasUsableAudio =
            localStream &&
            localStream.getAudioTracks().some(track => track.readyState === 'live');

        const hasUsableVideo =
            !needsVideo ||
            (localStream && localStream.getVideoTracks().some(track => track.readyState === 'live'));

        if (localStream && hasUsableAudio && hasUsableVideo) {
            localStream.getTracks().forEach(track => {
                track.enabled = true;
            });
            return localStream;
        }

        stopStreamSafely(localStream);
        localStream = await tryGetUserMediaWithFallbacks(needsVideo);
        localStream.getTracks().forEach(track => {
            track.enabled = true;
        });

        return localStream;
    }

    async function handleVideoOffer(offer, answerEndpoint, wantsVideo = true) {
        if (!activeCallId) return;
        if (peerConnection) return;

        const localVideo = document.getElementById('client-local-video');
        const remoteVideo = document.getElementById('client-remote-video');
        const statusMsg = document.getElementById('status-message');

        try {
            clientUiConnected = false;

            await ensureRtcConfigLoaded();
            peerConnection = new RTCPeerConnection(window.rtcConfig);

                        peerConnection.ontrack = (event) => {
                const stream = event.streams && event.streams[0] ? event.streams[0] : null;
                if (!stream || !remoteVideo) return;

                if (remoteVideo.srcObject !== stream) {
                    remoteVideo.srcObject = stream;
                }

                configureClientMediaElement(remoteVideo, {
                    muted: false,
                    showVideo: wantsVideo
                });

                remoteVideo.play().catch(err => {
                    console.warn('Client remote media play warning:', err);
                });

                markClientCallConnected(wantsVideo);
            };


            peerConnection.onconnectionstatechange = () => {
                const state = peerConnection?.connectionState;
                console.log('Client peer connection state:', state);

                if (state === 'connected') {
                    markClientCallConnected(wantsVideo);
                }
            };

            peerConnection.oniceconnectionstatechange = () => {
                const iceState = peerConnection?.iceConnectionState;
                console.log('Client ICE state:', iceState);

                if (iceState === 'connected' || iceState === 'completed') {
                    markClientCallConnected(wantsVideo);
                }
            };

            localStream = await ensureClientLocalStream(wantsVideo);

            if (localVideo) {
                localVideo.srcObject = localStream;
                configureClientMediaElement(localVideo, {
                    muted: true,
                    showVideo: wantsVideo
                });
                localVideo.play().catch(err => {
                    console.warn('Client local media play warning:', err);
                });
            }

            localStream.getTracks().forEach(track => {
                peerConnection.addTrack(track, localStream);
            });

            await peerConnection.setRemoteDescription(
                new RTCSessionDescription(typeof offer === 'string' ? JSON.parse(offer) : offer)
            );

            const answer = await peerConnection.createAnswer();
            await peerConnection.setLocalDescription(answer);

            await waitForIceGatheringComplete(peerConnection, 6000);

            const finalAnswer = peerConnection.localDescription;
            if (!finalAnswer?.type || !finalAnswer?.sdp) {
                throw new Error('Answer SDP is missing.');
            }

            const answerRes = await fetch(apiUrl(answerEndpoint), {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders({
                    'Content-Type': 'application/json'
                }),
                body: JSON.stringify({
                    answer: {
                        type: finalAnswer.type,
                        sdp: finalAnswer.sdp
                    }
                })
            });

            if (!answerRes.ok) {
                const err = await answerRes.json().catch(() => ({}));
                throw new Error(err.message || 'Failed to send answer.');
            }

            if (statusMsg) {
                statusMsg.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Finalizing connection...';
                statusMsg.style.color = '';
            }

            monitorClientNetworkQuality();
        } catch (err) {
            console.error('Error handling interpreter offer:', err);
            alert('A connection error occurred: ' + (err?.message || err));
            await endCall(true);
        }
    }



    async function createAndSendClientOffer(callId, wantsVideo = true) {
    if (!callId) {
        throw new Error('Missing call id for offer creation.');
    }

    if (peerConnection) {
        return;
    }

    const localVideo = document.getElementById('client-local-video');
    const remoteVideo = document.getElementById('client-remote-video');
    const statusMsg = document.getElementById('status-message');
    const statusDetails = document.getElementById('status-details');

    clientUiConnected = false;

    await ensureRtcConfigLoaded();
    peerConnection = new RTCPeerConnection(window.rtcConfig);

    peerConnection.ontrack = (event) => {
        const stream = event.streams && event.streams[0] ? event.streams[0] : null;
        if (!stream || !remoteVideo) return;

        if (remoteVideo.srcObject !== stream) {
            remoteVideo.srcObject = stream;
        }

        configureClientMediaElement(remoteVideo, {
            muted: false,
            showVideo: wantsVideo
        });

        remoteVideo.play().catch(err => {
            console.warn('Client remote media play warning:', err);
        });

        markClientCallConnected(wantsVideo);
    };

    peerConnection.onconnectionstatechange = () => {
        const state = peerConnection?.connectionState;
        console.log('Client peer connection state:', state);

        if (state === 'connected') {
            markClientCallConnected(wantsVideo);
        }
    };

    peerConnection.oniceconnectionstatechange = () => {
        const iceState = peerConnection?.iceConnectionState;
        console.log('Client ICE state:', iceState);

        if (iceState === 'connected' || iceState === 'completed') {
            markClientCallConnected(wantsVideo);
        }
    };

    localStream = await ensureClientLocalStream(wantsVideo);

    if (localVideo) {
        localVideo.srcObject = localStream;
        configureClientMediaElement(localVideo, {
            muted: true,
            showVideo: wantsVideo
        });
        localVideo.play().catch(err => {
            console.warn('Client local media play warning:', err);
        });
    }

    localStream.getTracks().forEach(track => {
        peerConnection.addTrack(track, localStream);
    });

    const offer = await peerConnection.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: wantsVideo
    });

    await peerConnection.setLocalDescription(offer);
    await waitForIceGatheringComplete(peerConnection, 1200);

    const finalOffer = peerConnection.localDescription;
    if (!finalOffer?.type || !finalOffer?.sdp) {
        throw new Error('Offer SDP is missing.');
    }

    const offerRes = await fetch(apiUrl(`/api/calls/${callId}/offer`), {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders({
            'Content-Type': 'application/json'
        }),
        body: JSON.stringify({
            offer: {
                type: finalOffer.type,
                sdp: finalOffer.sdp
            }
        })
    });

    if (!offerRes.ok) {
        const err = await offerRes.json().catch(() => ({}));
        throw new Error(err.message || 'Failed to send offer.');
    }

    if (statusMsg) {
        statusMsg.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Connecting media...';
        statusMsg.style.color = '';
    }

    if (statusDetails) {
        statusDetails.innerText = 'Opening microphone and camera...';
    }

    monitorClientNetworkQuality();
}



    async function requestImmediateClientInterpreterCall(language, type, dialOutNeeded = false) {
        if (!window.USER_ID && !window.userId && !sessionStorage.getItem('userId')) {
            alert('You must be logged in to call an interpreter.');
            return;
        }

        const wantsVideo =
            String(type || '').trim().toLowerCase() === 'video' ||
            String(type || '').trim().toLowerCase() === 'vri';

        const serviceCategory =
            document.getElementById('request-service-category')?.value || 'Medical';

        try {
            localStream = await tryGetUserMediaWithFallbacks(wantsVideo);

            const preview = document.getElementById('client-preview-video');
            if (preview) {
                preview.srcObject = localStream;
                configureClientMediaElement(preview, {
                    muted: true,
                    showVideo: wantsVideo
                });
                preview.play().catch(() => {});
            }
        } catch (e) {
            console.error('Interpreter call media permission error:', e);
            alert(
                wantsVideo
                    ? 'Camera and Microphone access is required to place a video call.'
                    : 'Microphone access is required to place an audio call.'
            );
            return;
        }

        if (peerConnection) {
            peerConnection.close();
            peerConnection = null;
        }

        clientUiConnected = false;

        const statusDiv = document.getElementById('client-call-status');
        const statusMsg = document.getElementById('status-message');
        const statusDetails = document.getElementById('status-details');

        if (statusDiv) statusDiv.style.display = 'flex';
        if (statusMsg) {
            statusMsg.innerHTML = '<i class="fas fa-phone-volume"></i> Calling Interpreter...';
            statusMsg.style.color = '';
        }
        if (statusDetails) {
            statusDetails.innerText = 'Waiting for an interpreter to accept...';
        }

        try {
            const response = await fetch(apiUrl('/api/calls'), {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders({
                    'Content-Type': 'application/json'
                }),
                body: JSON.stringify({
                    language,
                    type: wantsVideo ? 'VRI' : 'OPI',
                    serviceCategory,
                    clientName:
                        sessionStorage.getItem('clientName') ||
                        sessionStorage.getItem('userName') ||
                        'Client',
                    dialOutNeeded: !!dialOutNeeded,
                    userTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
                })
            });

            const resData = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw new Error(resData.message || 'Failed to create interpreter call.');
            }

            activeCallId = String(
                resData.callId || resData.id || resData.publicCallId || ''
            ).trim();

            if (!activeCallId) {
                throw new Error('Call id was not returned.');
            }

            if (callListenerUnsubscribe) {
                clearInterval(callListenerUnsubscribe);
                callListenerUnsubscribe = null;
            }

            callListenerUnsubscribe = setInterval(async () => {
                if (!activeCallId) {
                    clearInterval(callListenerUnsubscribe);
                    callListenerUnsubscribe = null;
                    return;
                }

                try {
                    const poll = await fetch(apiUrl(`/api/calls/${activeCallId}`), {
                        credentials: 'include',
                        headers: authHeaders(),
                        cache: 'no-store'
                    });

                    if (!activeCallId) return;

                    if (!poll.ok) {
                        console.error(`Interpreter call polling failed with status: ${poll.status}`);
                        return;
                    }

                    const data = await poll.json().catch(() => ({}));
                    if (!activeCallId) return;

                    const status = String(data.status || '').toLowerCase();
                    const offer = data.offer;

                    if (status === 'active' || status === 'connected') {
    if (statusMsg && !clientUiConnected) {
        statusMsg.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Interpreter accepted. Connecting media...';
        statusMsg.style.color = '';
    }

    if (statusDetails && !clientUiConnected) {
        statusDetails.innerText = 'Opening microphone and camera...';
    }

    if (!peerConnection && !offer) {
        await createAndSendClientOffer(activeCallId, wantsVideo);
        return;
    }

    if (offer && peerConnection && !peerConnection.currentRemoteDescription) {
        await peerConnection.setRemoteDescription(
            new RTCSessionDescription(typeof offer === 'string' ? JSON.parse(offer) : offer)
        );
        return;
    }

    if (offer && !peerConnection) {
        const parsedOffer =
            typeof offer === 'string' ? JSON.parse(offer) : offer;

        await handleVideoOffer(
            parsedOffer,
            `/api/calls/${activeCallId}/answer`,
            wantsVideo
        );
    }
} else if (status === 'ringing' || status === 'pending' || status === 'waiting') {
                        if (statusMsg && !clientUiConnected) {
                            statusMsg.innerHTML = '<i class="fas fa-phone-volume"></i> Calling Interpreter...';
                            statusMsg.style.color = '';
                        }
                        if (statusDetails && !clientUiConnected) {
                            statusDetails.innerText = 'Waiting for an interpreter to accept...';
                        }
                    } else if (
                        status === 'completed' ||
                        status === 'rejected' ||
                        status === 'missed' ||
                        status === 'cancelled' ||
                        status === 'no_interpreters' ||
                        status === 'no_interpreters_available'
                    ) {
                        await endCall(true);
                    }
                } catch (e) {
                    console.error('Error during interpreter call status polling:', e);
                }
            }, 250);
        } catch (e) {
            console.error('Error calling interpreter:', e);
            alert('Failed to initiate interpreter call: ' + (e.message || e));
            const statusDiv = document.getElementById('client-call-status');
            if (statusDiv) statusDiv.style.display = 'none';
            stopStreamSafely(localStream);
            localStream = null;
        }
    }

    async function cancelRequest() {
        if (!activeCallId) return;

        try {
            await fetch(apiUrl(`/api/calls/${activeCallId}`), {
                method: 'PATCH',
                credentials: 'include',
                headers: authHeaders({
                    'Content-Type': 'application/json'
                }),
                body: JSON.stringify({ status: 'cancelled' })
            });
        } catch (e) {
            console.error('Cancel interpreter request error:', e);
        }

        await endCall(true);
    }

    async function endCall(skipServerEnd = false) {
        const endedCallId = activeCallId;

        if (callListenerUnsubscribe) {
            clearInterval(callListenerUnsubscribe);
            callListenerUnsubscribe = null;
        }

        resetClientPeerConnectionOnly();

        const localVideo = document.getElementById('client-local-video');
        const remoteVideo = document.getElementById('client-remote-video');
        const preview = document.getElementById('client-preview-video');
        const waitingModal = document.getElementById('client-call-status');
        const videoModal = document.getElementById('client-video-modal');

        if (localVideo) {
            localVideo.pause?.();
            localVideo.srcObject = null;
        }
        if (remoteVideo) {
            remoteVideo.pause?.();
            remoteVideo.srcObject = null;
        }
        if (preview) {
            preview.pause?.();
            preview.srcObject = null;
        }

        stopStreamSafely(localStream);
        localStream = null;

        if (!skipServerEnd && endedCallId) {
            try {
                const endRes = await fetch(apiUrl(`/api/calls/${endedCallId}/end`), {
                    method: 'POST',
                    credentials: 'include',
                    headers: authHeaders({
                        'Content-Type': 'application/json'
                    }),
                    body: JSON.stringify({
                        queueSeconds: 0,
                        holdSeconds: 0,
                        conferenceSeconds: 0
                    })
                });

                if (!endRes.ok) {
                    const errData = await endRes.json().catch(() => ({}));
                    console.error('End interpreter call failed:', errData);
                }
            } catch (err) {
                console.error('End interpreter call request error:', err);
            }
        }

        if (videoModal) videoModal.style.display = 'none';
        if (waitingModal) waitingModal.style.display = 'none';

        activeCallId = null;
        clientUiConnected = false;
        stopCallTimer();
    }

    function getState() {
        return {
            currentCallId: activeCallId,
            hasPeerConnection: !!peerConnection,
            hasLocalStream: !!localStream,
            connected: !!clientUiConnected
        };
    }

    function toggleAudio() {
        if (!localStream) return false;
        const audioTrack = localStream.getAudioTracks()[0];
        if (!audioTrack) return false;
        audioTrack.enabled = !audioTrack.enabled;
        return audioTrack.enabled;
    }

    function toggleVideo() {
        if (!localStream) return false;
        const videoTrack = localStream.getVideoTracks()[0];
        if (!videoTrack) return false;
        videoTrack.enabled = !videoTrack.enabled;
        return videoTrack.enabled;
    }

    window.requestImmediateClientInterpreterCall = requestImmediateClientInterpreterCall;

    window.clientInterpreterCallControls = {
        cancelRequest,
        endCall,
        toggleAudio,
        toggleVideo,
        getState
    };
})();



    window.ClientInterpreterCallModule = {
    create({
        authHeaders,
        getCurrentUserId,
        api,
        ui
    }) {
        let currentCallId = null;
        let pc = null;
        let stream = null;
        let connected = false;
        let ended = false;
        let pollTimer = null;

        const boundUi = {
            waitingModal: null,
            activeModal: null,
            statusMessage: null,
            statusDetails: null,
            waitingText: null,
            localActiveVideo: null,
            remoteVideo: null,
            onConnected: null,
            onEnded: null,
            ...(ui || {})
        };

        function bindElements(elements = {}) {
            Object.assign(boundUi, elements || {});
        }

        function stopTracksSafe(s) {
            if (!s) return;
            try {
                s.getTracks().forEach(t => t.stop());
            } catch (_) {}
        }

        function closePcSafe() {
            if (!pc) return;
            try { pc.ontrack = null; } catch (_) {}
            try { pc.onconnectionstatechange = null; } catch (_) {}
            try { pc.oniceconnectionstatechange = null; } catch (_) {}
            try { pc.onicecandidate = null; } catch (_) {}
            try { pc.close(); } catch (_) {}
            pc = null;
        }

        function configureMediaElement(el, { muted = false, showVideo = true } = {}) {
            if (!el) return;

            el.autoplay = true;
            el.playsInline = true;
            el.muted = !!muted;
            el.setAttribute('autoplay', '');
            el.setAttribute('playsinline', '');
            el.setAttribute('webkit-playsinline', '');

            if (showVideo) {
                el.style.display = 'block';
                el.style.width = '';
                el.style.height = '';
                el.style.opacity = '1';
                el.style.pointerEvents = '';
                el.style.position = '';
                el.style.left = '';
                el.style.top = '';
            } else {
                el.style.display = 'block';
                el.style.width = '1px';
                el.style.height = '1px';
                el.style.opacity = '0';
                el.style.pointerEvents = 'none';
                el.style.position = 'absolute';
                el.style.left = '-9999px';
                el.style.top = '0';
            }
        }

        async function ensureLocalStream(wantsVideo) {
            if (stream) {
                const hasAudio = stream.getAudioTracks().some(t => t.readyState === 'live');
                const hasVideo = !wantsVideo || stream.getVideoTracks().some(t => t.readyState === 'live');

                if (hasAudio && hasVideo) {
                    stream.getTracks().forEach(t => { t.enabled = true; });
                    return stream;
                }

                stopTracksSafe(stream);
                stream = null;
            }

            if (typeof window.getInterpreterMediaWithFallbacks === 'function') {
                stream = await window.getInterpreterMediaWithFallbacks(!!wantsVideo);
            } else if (typeof window.tryGetUserMediaWithFallbacks === 'function') {
                stream = await window.tryGetUserMediaWithFallbacks(!!wantsVideo);
            } else {
                stream = await navigator.mediaDevices.getUserMedia({
                    audio: {
                        echoCancellation: true,
                        noiseSuppression: true,
                        autoGainControl: true
                    },
                    video: wantsVideo ? true : false
                });
            }

            stream.getTracks().forEach(t => { t.enabled = true; });
            return stream;
        }

        async function createAnswerFromOffer(offer, wantsVideo) {
            if (!currentCallId) {
                throw new Error('Missing call id.');
            }

            if (pc) return;

            if (typeof window.ensureRtcConfigLoaded === 'function') {
                await window.ensureRtcConfigLoaded();
            }

            const rtc = window.rtcConfig || {
                iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
                iceCandidatePoolSize: 10
            };

            pc = new RTCPeerConnection(rtc);

            pc.ontrack = (event) => {
                const remote = event.streams && event.streams[0] ? event.streams[0] : null;
                if (!remote) return;

                if (boundUi.remoteVideo) {
                    if (boundUi.remoteVideo.srcObject !== remote) {
                        boundUi.remoteVideo.srcObject = remote;
                    }

                    configureMediaElement(boundUi.remoteVideo, {
                        muted: false,
                        showVideo: wantsVideo
                    });

                    boundUi.remoteVideo.play?.().catch(() => {});
                }
            };

            pc.onconnectionstatechange = () => {
                const state = pc?.connectionState;
                if (state === 'connected' && !connected) {
                    connected = true;

                    if (boundUi.waitingModal) boundUi.waitingModal.style.display = 'none';
                    if (boundUi.activeModal) boundUi.activeModal.style.display = 'flex';

                    if (boundUi.statusMessage) {
                        boundUi.statusMessage.innerHTML = '<i class="fas fa-check-circle"></i> Connected!';
                        boundUi.statusMessage.style.color = '#27ae60';
                    }

                    if (typeof boundUi.onConnected === 'function') {
                        boundUi.onConnected({ callId: currentCallId });
                    }
                }
            };

            pc.oniceconnectionstatechange = () => {
                const state = pc?.iceConnectionState;
                if ((state === 'connected' || state === 'completed') && !connected) {
                    connected = true;

                    if (boundUi.waitingModal) boundUi.waitingModal.style.display = 'none';
                    if (boundUi.activeModal) boundUi.activeModal.style.display = 'flex';

                    if (boundUi.statusMessage) {
                        boundUi.statusMessage.innerHTML = '<i class="fas fa-check-circle"></i> Connected!';
                        boundUi.statusMessage.style.color = '#27ae60';
                    }

                    if (typeof boundUi.onConnected === 'function') {
                        boundUi.onConnected({ callId: currentCallId });
                    }
                }
            };

            stream = await ensureLocalStream(wantsVideo);

            if (boundUi.localActiveVideo) {
                boundUi.localActiveVideo.srcObject = stream;

                configureMediaElement(boundUi.localActiveVideo, {
                    muted: true,
                    showVideo: wantsVideo
                });

                boundUi.localActiveVideo.play?.().catch(() => {});
            }

            stream.getTracks().forEach(track => {
                pc.addTrack(track, stream);
            });

            await pc.setRemoteDescription(
                new RTCSessionDescription(
                    typeof offer === 'string' ? JSON.parse(offer) : offer
                )
            );

            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);

            if (typeof window.waitForIceGatheringComplete === 'function') {
                await window.waitForIceGatheringComplete(pc, 1200);
            } else {
                await new Promise(resolve => setTimeout(resolve, 1200));
            }

            const finalAnswer = pc.localDescription;
            if (!finalAnswer?.type || !finalAnswer?.sdp) {
                throw new Error('Answer SDP is missing.');
            }

            await api.sendAnswer({
                callId: currentCallId,
                answer: {
                    type: finalAnswer.type,
                    sdp: finalAnswer.sdp
                }
            });
        }

        async function waitForOfferAndAnswer(wantsVideo) {
            if (pollTimer) {
                clearInterval(pollTimer);
                pollTimer = null;
            }

            pollTimer = setInterval(async () => {
                if (ended || !currentCallId) {
                    clearInterval(pollTimer);
                    pollTimer = null;
                    return;
                }

                try {
                    const state = await api.fetchCallState({ callId: currentCallId });
                    const status = String(state?.status || '').toLowerCase();
                    const offer = state?.offer;

                    if (
                        (status === 'completed' ||
                         status === 'cancelled' ||
                         status === 'rejected' ||
                         status === 'ended') &&
                        !connected
                    ) {
                        await endCall({
                            notifyServer: false,
                            closeUi: true,
                            reason: 'Call ended before media connected'
                        });
                        return;
                    }

                    if (offer && !pc) {
                        clearInterval(pollTimer);
                        pollTimer = null;
                        await createAnswerFromOffer(offer, wantsVideo);
                    }
                } catch (err) {
                    console.error('Interpreter media offer polling error:', err);
                }
            }, 700);
        }

        async function start({ callId, wantsVideo }) {
            currentCallId = String(callId || '').trim();
            if (!currentCallId) {
                throw new Error('Missing call id.');
            }

            await api.acceptIncomingCall({ callId: currentCallId });
            await waitForOfferAndAnswer(!!wantsVideo);

            return {
                callId: currentCallId
            };
        }

        async function endCall({
            notifyServer = true,
            closeUi = true,
            reason = 'Call ended'
        } = {}) {
            ended = true;

            if (pollTimer) {
                clearInterval(pollTimer);
                pollTimer = null;
            }

            closePcSafe();
            stopTracksSafe(stream);
            stream = null;

            if (closeUi) {
                if (boundUi.localActiveVideo) {
                    boundUi.localActiveVideo.pause?.();
                    boundUi.localActiveVideo.srcObject = null;
                }

                if (boundUi.remoteVideo) {
                    boundUi.remoteVideo.pause?.();
                    boundUi.remoteVideo.srcObject = null;
                }

                if (boundUi.activeModal) boundUi.activeModal.style.display = 'none';
                if (boundUi.waitingModal) boundUi.waitingModal.style.display = 'none';
            }

            if (typeof boundUi.onEnded === 'function') {
                boundUi.onEnded({ reason, notifyServer, callId: currentCallId });
            }
        }

        return {
    bindElements,

    beginIncomingAcceptedCall: (opts = {}) => start({
        callId:
            opts.callId ||
            opts.id ||
            opts.publicCallId ||
            currentCallId,
        wantsVideo:
            typeof opts.wantsVideo === 'boolean'
                ? opts.wantsVideo
                : (
                    String(opts.type || '').toLowerCase() === 'video' ||
                    String(opts.type || '').toLowerCase() === 'vri'
                )
    }),

    start: (opts = {}) => start({
        callId:
            opts.callId ||
            opts.id ||
            opts.publicCallId ||
            currentCallId,
        wantsVideo:
            typeof opts.wantsVideo === 'boolean'
                ? opts.wantsVideo
                : (
                    String(opts.type || '').toLowerCase() === 'video' ||
                    String(opts.type || '').toLowerCase() === 'vri'
                )
    }),

    endCall: (opts = {}) => endCall(opts)
};
    }
};
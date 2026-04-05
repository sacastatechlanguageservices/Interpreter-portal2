window.APP_CONFIG = window.APP_CONFIG || {};


let USER_ID = null;
let CLIENT_PUBLIC_ID = '';
let CLIENT_PROFILE = {};
let activeCallId = null;
let lastEndedCallId = null;
let callListenerUnsubscribe = null;
let checklistLang = '';
let checklistType = '';
let escalationTimer = null;
let localStream = null;
let peerConnection = null;
let testStream = null;
let currentApptPage = 1;
const apptsPerPage = 5;
let allAppointments = [];
let filteredAppointments = [];
let rescheduleApptId = null;
let rescheduleInterpreterId = null;
let clientNetworkInterval = null;
let clientHistoryData = [];
let clientHistoryInterval = null;
let isSupportCall = false;
let callTimerInterval = null;
let callStartTime = null;
let clientTwilioRoom = null;
let clientTwilioJoining = false;
let clientUiConnected = false;
let clientJoinDecisionInFlight = false;
let activeAppointmentId = null;
let activeAppointmentJoinPoll = null;
let handledInterpreterRequestAt = null;


function isModuleOwnedImmediateClientInterpreterCall() {
    if (isSupportCall) return false;
    if (activeAppointmentId) return false;

    const controls = window.clientInterpreterCallControls;
    if (!controls || typeof controls.getState !== 'function') return false;

    try {
        const state = controls.getState() || {};
        return !!state.currentCallId;
    } catch (_) {
        return false;
    }
}

function markClientCallConnected(wantsVideo = true) {
    if (clientUiConnected) return;
    clientUiConnected = true;

    const waitingModal = document.getElementById('client-call-status');
    const videoModal = document.getElementById('client-video-modal');
    const statusMsg = document.getElementById('status-message');

    if (waitingModal) waitingModal.style.display = 'none';
    if (videoModal) videoModal.style.display = 'flex';

    openClientCallModal(wantsVideo);
    startCallTimer();
    playConnectionSound();

    if (statusMsg) {
        statusMsg.innerHTML = '<i class="fas fa-check-circle"></i> Connected!';
        statusMsg.style.color = '#27ae60';
    }
}

let rtcConfig = {
    iceServers: window.APP_CONFIG.DEFAULT_ICE_SERVERS,
    iceCandidatePoolSize: 10,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require'
};

async function ensureRtcConfigLoaded() {
    rtcConfig = await getRtcConfig();
    return rtcConfig;
}



let clientCallPollInFlight = false;

function stopStreamSafely(stream) {
    if (!stream) return;
    stream.getTracks().forEach(track => {
        try { track.stop(); } catch (_) {}
    });
}


function resolveFileUrl(filePath) {
    const raw = String(filePath || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw) || raw.startsWith('data:')) return raw;

    const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '');
    const protectedPath = normalized.startsWith('uploads/')
        ? `/api/files/${encodeURIComponent(normalized)}`
        : `/${normalized}`;

    return `${String(window.APP_CONFIG.API_BASE_URL || window.location.origin).replace(/\/+$/, '')}${protectedPath}`;
}


function closePeerConnectionSafely() {
    if (!peerConnection) return;
    try { peerConnection.ontrack = null; } catch (_) {}
    try { peerConnection.onconnectionstatechange = null; } catch (_) {}
    try { peerConnection.oniceconnectionstatechange = null; } catch (_) {}
    try { peerConnection.close(); } catch (_) {}
    peerConnection = null;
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


function waitForIceGatheringComplete(pc, timeoutMs = 600) {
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
            if (pc.iceGatheringState === 'complete') {
                finish();
            }
        };

        const timer = setTimeout(() => {
            console.warn('Client ICE gathering timeout reached before complete state.');
            finish();
        }, timeoutMs);

        pc.addEventListener('icegatheringstatechange', checkState);
    });
}

async function getCurrentPositionReliable() {
    return new Promise(resolve => {
        if (!navigator.geolocation) {
            resolve(null);
            return;
        }

        navigator.geolocation.getCurrentPosition(
            pos => {
                resolve({
                    lat: pos.coords.latitude,
                    lng: pos.coords.longitude,
                    latitude: pos.coords.latitude,
                    longitude: pos.coords.longitude,
                    accuracy: Number(pos.coords.accuracy || 0),
                    heading: Number(pos.coords.heading || 0),
                    speed: Number(pos.coords.speed || 0),
                    timestamp: Number(pos.timestamp || Date.now())
                });
            },
            err => {
                console.warn('Geolocation failed:', err);
                resolve(null);
            },
            {
                enableHighAccuracy: true,
                timeout: 10000,
                maximumAge: 0
            }
        );
    });
}

function authHeaders(extra = {}) {
    return {
        'X-Portal-Role': 'client',
        ...extra
    };
}

// --- Country Codes ---
const COUNTRY_CODES = [
    { name: "USA/Canada", code: "+1" },
    { name: "UK", code: "+44" },
    { name: "Uganda", code: "+256" },
    { name: "Kenya", code: "+254" },
    { name: "Tanzania", code: "+255" },
    { name: "Rwanda", code: "+250" },
    { name: "South Africa", code: "+27" },
    { name: "Nigeria", code: "+234" },
    { name: "Ghana", code: "+233" },
    { name: "Egypt", code: "+20" },
    { name: "India", code: "+91" },
    { name: "China", code: "+86" },
    { name: "Japan", code: "+81" },
    { name: "Australia", code: "+61" },
    { name: "New Zealand", code: "+64" },
    { name: "Germany", code: "+49" },
    { name: "France", code: "+33" },
    { name: "Italy", code: "+39" },
    { name: "Spain", code: "+34" },
    { name: "Brazil", code: "+55" },
    { name: "Mexico", code: "+52" },
    { name: "Argentina", code: "+54" },
    { name: "Colombia", code: "+57" },
    { name: "Russia", code: "+7" },
    { name: "Turkey", code: "+90" },
    { name: "UAE", code: "+971" },
    { name: "Saudi Arabia", code: "+966" },
    { name: "Israel", code: "+972" },
    { name: "Pakistan", code: "+92" },
    { name: "Bangladesh", code: "+880" },
    { name: "Indonesia", code: "+62" },
    { name: "Philippines", code: "+63" },
    { name: "Vietnam", code: "+84" },
    { name: "Thailand", code: "+66" },
    { name: "South Korea", code: "+82" }
];

async function logoutUser() {
    try {
        await fetch('/api/logout', {
            method: 'POST',
            credentials: 'include',
            headers: {
    'X-Portal-Role': 'client'
}
        });
    } catch (error) {
        console.warn('Logout request failed:', error);
    } finally {
    sessionStorage.removeItem('userId');
    sessionStorage.removeItem('userRole');
    sessionStorage.removeItem('clientPublicId');
    sessionStorage.removeItem('clientCurrentView');
    window.location.href = 'login.html';
}
}

// --- Navigation ---

// --- Navigation Logic ---
let suppressClientViewHistoryPush = false;

function updateClientViewHistory(viewId, replace = false) {
    const safeViewId = String(viewId || '').trim() || 'dashboard';
    const state = { clientView: safeViewId };

    if (replace) {
        window.history.replaceState(state, '', window.location.pathname);
    } else {
        const currentStateView = String(window.history.state?.clientView || '').trim();
        if (currentStateView !== safeViewId) {
            window.history.pushState(state, '', window.location.pathname);
        }
    }
}

window.addEventListener('popstate', function (event) {
    const viewFromState = String(
        event.state?.clientView ||
        sessionStorage.getItem('clientCurrentView') ||
        'dashboard'
    ).trim();

    suppressClientViewHistoryPush = true;

    try {
        switchView(
            viewFromState,
            document.querySelector(`.nav-item[onclick*="'${viewFromState}'"]`)
        );
    } finally {
        suppressClientViewHistoryPush = false;
    }
});

async function switchView(viewId, navElement) {
    const view = document.getElementById(viewId);
    if (!view) {
        console.warn('View not found:', viewId);
        return;
    }

    sessionStorage.setItem('clientCurrentView', viewId);

    if (!suppressClientViewHistoryPush) {
        updateClientViewHistory(viewId, false);
    }

    document.querySelectorAll('.view-container').forEach(el => {
        el.classList.add('hidden');
    });

    view.classList.remove('hidden');

    const pageTitle = document.getElementById('page-title');
    if (pageTitle) {
        pageTitle.innerText = viewId.charAt(0).toUpperCase() + viewId.slice(1);
    }

    document.querySelectorAll('.nav-item').forEach(el => {
        el.classList.remove('active');
    });

    if (navElement) {
        navElement.classList.add('active');
    }

    try {
        if (viewId === 'schedule') {
            await fetchClientAppointments();
        } else if (viewId === 'billing') {
            await fetchClientBilling();
        } else if (viewId === 'history') {
            fetchClientHistory();
        }
    } catch (error) {
        console.error(`Error loading ${viewId} view data:`, error);
    }
}

async function requestImmediateCall(lang, type, dialOutNeeded = false) {
    if (typeof window.requestImmediateClientInterpreterCall !== 'function') {
        console.error('requestImmediateClientInterpreterCall is not loaded.');
        alert('Client call module is not ready. Please refresh the page.');
        return;
    }

    return window.requestImmediateClientInterpreterCall(lang, type, dialOutNeeded);
}


const AUDIO_CONSTRAINTS = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true
};

function getPreferredVideoConstraints() {
    return {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 24, max: 30 },
        facingMode: 'user'
    };
}

async function tryGetUserMediaWithFallbacks(wantsVideo) {
    const attempts = wantsVideo
        ? [
            { audio: AUDIO_CONSTRAINTS, video: getPreferredVideoConstraints() },
            { audio: AUDIO_CONSTRAINTS, video: { facingMode: 'user' } },
            { audio: AUDIO_CONSTRAINTS, video: true }
        ]
        : [
            { audio: AUDIO_CONSTRAINTS, video: false }
        ];

    let lastError = null;

    for (const constraints of attempts) {
        try {
            const stream = await navigator.mediaDevices.getUserMedia(constraints);
            return stream;
        } catch (err) {
            lastError = err;
            console.warn('getUserMedia attempt failed:', constraints, err);
        }
    }

    throw lastError || new Error('Unable to access media devices.');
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
        localStream.getAudioTracks().forEach(track => {
            track.enabled = true;
        });
        localStream.getVideoTracks().forEach(track => {
            track.enabled = true;
        });
        return localStream;
    }

    stopStreamSafely(localStream);
    localStream = await tryGetUserMediaWithFallbacks(needsVideo);

    localStream.getAudioTracks().forEach(track => {
        track.enabled = true;
    });
    localStream.getVideoTracks().forEach(track => {
        track.enabled = true;
    });

    return localStream;
}


function configureClientMediaElement(el, { muted = false, showVideo = true } = {}) {
    if (!el) return;

    el.autoplay = true;
    el.playsInline = true;
    el.muted = muted;

    el.setAttribute('autoplay', '');
    el.setAttribute('playsinline', '');
    el.setAttribute('webkit-playsinline', '');

    if (showVideo) {
        el.style.display = 'block';
        el.style.width = '';
        el.style.height = '';
        el.style.opacity = '1';
        el.style.pointerEvents = '';
    } else {
        // Keep media element alive for mobile audio playback.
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


function setAccentColor(color) {
    document.documentElement.style.setProperty('--accent-color', color);
    sessionStorage.setItem('accentColor', color);
}

function setFont(fontFamily) {
    document.documentElement.style.setProperty('--font-family', fontFamily);
    sessionStorage.setItem('fontFamily', fontFamily);
}

function loadSettings() {
    // 1. Theme (Dark Mode)
    const theme = sessionStorage.getItem('theme');
    const themeToggle = document.getElementById('theme-toggle');
    
    if (theme === 'dark') {
        document.documentElement.setAttribute('data-theme', 'dark');
        if (themeToggle) themeToggle.checked = true;
    }

    if (themeToggle) {
        themeToggle.addEventListener('change', function() {
            if (this.checked) {
                document.documentElement.setAttribute('data-theme', 'dark');
                sessionStorage.setItem('theme', 'dark');
            } else {
                document.documentElement.removeAttribute('data-theme');
                sessionStorage.setItem('theme', 'light');
            }
        });
    }

    // 2. Accent Color
    const savedColor = sessionStorage.getItem('accentColor');
    if (savedColor) document.documentElement.style.setProperty('--accent-color', savedColor);

    // 3. Font Style
    const savedFont = sessionStorage.getItem('fontFamily');
    if (savedFont) {
        document.documentElement.style.setProperty('--font-family', savedFont);
        const fontSelect = document.querySelector('#settings select');
        if (fontSelect) fontSelect.value = savedFont;
    }

    // 4. Sound Notifications
    const soundEnabled = sessionStorage.getItem('soundEnabled') !== 'false';
    const soundToggle = document.getElementById('sound-toggle');
    if (soundToggle) {
        soundToggle.checked = soundEnabled;
        soundToggle.addEventListener('change', function() {
            sessionStorage.setItem('soundEnabled', this.checked);
        });
    }
}

async function cancelRequest() {
    if (isModuleOwnedImmediateClientInterpreterCall()) {
        await window.clientInterpreterCallControls.cancelRequest();
        return;
    }

    clientUiConnected = false;

    if (activeCallId) {
        if (escalationTimer) {
            clearTimeout(escalationTimer);
            escalationTimer = null;
        }

        try {
            if (isSupportCall) {
                await fetch(`/api/support/calls/${activeCallId}/cancel`, {
                    method: 'PATCH',
                    headers: authHeaders({
                        'Content-Type': 'application/json'
                    })
                });
            } else {
                await fetch(`/api/calls/${activeCallId}`, {
                    method: 'PATCH',
                    headers: authHeaders({
                        'Content-Type': 'application/json'
                    }),
                    body: JSON.stringify({ status: 'cancelled' })
                });
            }
        } catch (e) {
            console.error('Cancel request error:', e);
        }
    }

    if (callListenerUnsubscribe) {
        clearInterval(callListenerUnsubscribe);
        callListenerUnsubscribe = null;
    }

    if (localStream) {
        localStream.getTracks().forEach(t => t.stop());
        localStream = null;
    }

    const preview = document.getElementById('client-preview-video');
    if (preview) preview.srcObject = null;

    const statusModal = document.getElementById('client-call-status');
    if (statusModal) statusModal.style.display = 'none';

    activeCallId = null;
    stopCallTimer();
}



async function endClientCall(skipServerEnd = false) {
    if (isModuleOwnedImmediateClientInterpreterCall()) {
        await window.clientInterpreterCallControls.endCall();
        return;
    }

    clientUiConnected = false;

    const remoteVideo = document.getElementById('client-remote-video');
    const localVideo = document.getElementById('client-local-video');
    const videoModal = document.getElementById('client-video-modal');
    const waitingModal = document.getElementById('client-call-status');

    if (remoteVideo && remoteVideo.srcObject) {
        stopStreamSafely(remoteVideo.srcObject);
        remoteVideo.srcObject = null;
    }

    if (localVideo && localVideo.srcObject) {
        stopStreamSafely(localVideo.srcObject);
        localVideo.srcObject = null;
    }

    if (activeAppointmentJoinPoll) {
        clearInterval(activeAppointmentJoinPoll);
        activeAppointmentJoinPoll = null;
    }

    activeAppointmentId = null;
    handledInterpreterRequestAt = null;

    stopStreamSafely(localStream);
    localStream = null;

    closePeerConnectionSafely();

    if (clientNetworkInterval) {
        clearInterval(clientNetworkInterval);
        clientNetworkInterval = null;
    }

    if (escalationTimer) {
        clearTimeout(escalationTimer);
        escalationTimer = null;
    }

    const endedCallId = activeCallId;
    lastEndedCallId = endedCallId;

    if (callListenerUnsubscribe) {
        clearInterval(callListenerUnsubscribe);
        callListenerUnsubscribe = null;
    }

    let finalStatus = '';

    if (endedCallId) {
        try {
            const statusRes = await fetch(`/api/calls/${endedCallId}`, {
                headers: authHeaders(),
                cache: 'no-store'
            });

            if (statusRes.ok) {
                const statusData = await statusRes.json();
                finalStatus = String(statusData.status || '').toLowerCase();
            }
        } catch (e) {
            console.error('Failed to get final call status:', e);
        }
    }

    if (!skipServerEnd && endedCallId && USER_ID) {
        try {
            let endRes;

            if (isSupportCall) {
                endRes = await fetch(`/api/support/calls/${endedCallId}/end`, {
                    method: 'POST',
                    headers: authHeaders()
                });
            } else {
                endRes = await fetch(`/api/calls/${endedCallId}/end`, {
                    method: 'POST',
                    headers: authHeaders({
                        'Content-Type': 'application/json'
                    }),
                    body: JSON.stringify({
                        queueSeconds: 0,
                        holdSeconds: 0,
                        conferenceSeconds: 0
                    })
                });
            }

            if (!endRes.ok) {
                const errData = await endRes.json().catch(() => ({}));
                console.error('End call failed:', errData);
            }

            finalStatus = 'completed';
        } catch (err) {
            console.error('End call request error:', err);
        }
    }

    if (videoModal) videoModal.style.display = 'none';
    if (waitingModal) waitingModal.style.display = 'none';

    activeCallId = null;
    stopCallTimer();

    if (lastEndedCallId && finalStatus === 'completed') {
        showClientRatingModal();
    }
}


function resetMediaElements(localElId, remoteElId) {
    const localEl = document.getElementById(localElId);
    const remoteEl = document.getElementById(remoteElId);

    if (localEl) {
        localEl.pause?.();
        localEl.srcObject = null;
    }

    if (remoteEl) {
        remoteEl.pause?.();
        remoteEl.srcObject = null;
    }
}


function startCallTimer() {
    const timerEl = document.getElementById('client-call-timer');
    if (!timerEl) return;

    if (callTimerInterval) return; // avoid duplicate timers

    if (!callStartTime) {
        callStartTime = Date.now();
    }

    timerEl.innerText = "00:00:00";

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


async function handleVideoOffer(offer, answerEndpoint, wantsVideo = true) {
    if (!activeCallId) return;
    if (peerConnection) return;

    const localVideo = document.getElementById('client-local-video');
    const remoteVideo = document.getElementById('client-remote-video');
    const statusMsg = document.getElementById('status-message');

    try {
        clientUiConnected = false;

        await ensureRtcConfigLoaded();
        peerConnection = new RTCPeerConnection(rtcConfig);
        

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

            if (state === 'failed' || state === 'disconnected' || state === 'closed') {
                console.warn('Client connection state:', state);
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

        localStream.getAudioTracks().forEach(track => {
            track.enabled = true;
        });

        localStream.getVideoTracks().forEach(track => {
            track.enabled = true;
        });

        // IMPORTANT: use addTrack ONLY. Do not addTransceiver here.
        localStream.getTracks().forEach(track => {
            peerConnection.addTrack(track, localStream);
        });

        await peerConnection.setRemoteDescription(
            new RTCSessionDescription(typeof offer === 'string' ? JSON.parse(offer) : offer)
        );

        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);

        await waitForIceGatheringComplete(peerConnection, 6000);

        const answerRes = await fetch(apiUrl(answerEndpoint), {
    method: 'POST',
    credentials: 'include',
    headers: authHeaders({
        'Content-Type': 'application/json'
    }),
    body: JSON.stringify({ answer: peerConnection.localDescription })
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
    console.error("Error handling video offer:", err);
    alert("A connection error occurred: " + (err?.message || err));
    await endClientCall();
}
}




function toggleClientAudio() {
    if (isModuleOwnedImmediateClientInterpreterCall()) {
        return window.clientInterpreterCallControls.toggleAudio();
    }

    if (localStream) {
        const audioTrack = localStream.getAudioTracks()[0];
        if (audioTrack) {
            audioTrack.enabled = !audioTrack.enabled;
            const btn = document.getElementById('btn-client-mute');
            const icon = btn?.querySelector('i');
            if (btn && icon) {
                if (audioTrack.enabled) {
                    btn.style.background = 'rgba(0,0,0,0.6)';
                    icon.className = 'fas fa-microphone';
                } else {
                    btn.style.background = 'var(--danger-color)';
                    icon.className = 'fas fa-microphone-slash';
                }
            }
        }
    }
}

function toggleClientVideo() {
    if (isModuleOwnedImmediateClientInterpreterCall()) {
        return window.clientInterpreterCallControls.toggleVideo();
    }

    if (localStream) {
        const videoTrack = localStream.getVideoTracks()[0];
        if (videoTrack) {
            videoTrack.enabled = !videoTrack.enabled;
            const btn = document.getElementById('btn-client-video');
            const icon = btn?.querySelector('i');
            if (btn && icon) {
                if (videoTrack.enabled) {
                    btn.style.background = 'rgba(0,0,0,0.6)';
                    icon.className = 'fas fa-video';
                } else {
                    btn.style.background = 'var(--danger-color)';
                    icon.className = 'fas fa-video-slash';
                }
            }
        }
    }
}

async function toggleClientPiP() {
    const video = document.getElementById('client-remote-video');
    if (!video) return;

    try {
        if (document.pictureInPictureElement) {
            await document.exitPictureInPicture();
        } else if (document.pictureInPictureEnabled) {
            await video.requestPictureInPicture();
        }
    } catch (error) {
        console.error("PiP failed:", error);
    }
}

function monitorClientNetworkQuality() {
    const indicator = document.getElementById('client-network-indicator');
    const textEl = document.getElementById('client-network-text');
    if (!indicator || !textEl) return;

    indicator.style.display = 'flex';

    clientNetworkInterval = setInterval(async () => {
        if (!peerConnection || peerConnection.connectionState !== 'connected') {
            return;
        }

        try {
            const stats = await peerConnection.getStats();
            let rtt = 0;
            
            stats.forEach(report => {
                if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.currentRoundTripTime) {
                    rtt = report.currentRoundTripTime * 1000;
                }
            });

            if (rtt < 100) { textEl.innerText = 'Excellent'; textEl.style.color = '#2ecc71'; }
            else if (rtt < 300) { textEl.innerText = 'Good'; textEl.style.color = '#f1c40f'; }
            else { textEl.innerText = 'Poor'; textEl.style.color = '#e74c3c'; }
        } catch (e) {
            console.error("Stats error", e);
        }
    }, 2000);
}

// --- Dial Pad Logic ---
function populateClientCountryCodes() {
    const select = document.getElementById('client-country-code');
    if (!select) return;
    
    // Sort by country name
    COUNTRY_CODES.sort((a, b) => a.name.localeCompare(b.name));
    
    select.innerHTML = '';
    COUNTRY_CODES.forEach(country => {
        const option = document.createElement('option');
        option.value = country.code;
        option.text = `${country.code}`;
        select.appendChild(option);
    });
    
    // Default to +1
    select.value = "+1";
}

function toggleClientDialPad() {
    const pad = document.getElementById('client-dial-pad');
    if (pad.style.display === 'none' || pad.style.display === '') {
        pad.style.display = 'block';
    } else {
        pad.style.display = 'none';
    }
}

function clientDialDigit(digit) {
    const input = document.getElementById('client-dial-input');
    if (input) input.value += digit;
}

function clientClearDial() {
    const input = document.getElementById('client-dial-input');
    if (input) input.value = '';
    document.getElementById('client-dial-status').innerText = '';
}

function openClientCallModal(isVideo = true) {
    const modal = document.getElementById('client-video-modal');
    const remoteVideo = document.getElementById('client-remote-video');
    const localVideo = document.getElementById('client-local-video');

    if (!modal) return;

    modal.style.display = 'flex';

    if (isVideo) {
        if (remoteVideo) remoteVideo.style.display = 'block';
        if (localVideo) localVideo.style.display = 'block';
    } else {
        if (remoteVideo) remoteVideo.style.display = 'none';
        if (localVideo) localVideo.style.display = 'none';
    }
}

async function initiateClientDialOut() {
    const code = document.getElementById('client-country-code').value;
    const number = document.getElementById('client-dial-input').value;
    const status = document.getElementById('client-dial-status');

    if (!number) {
        status.innerText = "Enter a number.";
        status.style.color = "var(--danger-color)";
        return;
    }

    if (activeCallId && USER_ID) {
        fetch(`/api/calls/${activeCallId}/dialout`, {
    method: 'POST',
    credentials: 'include',
    headers: authHeaders({
        'Content-Type': 'application/json'
    }),
    body: JSON.stringify({
        targetNumber: code + number,
        requestedBy: USER_ID
    })
});
            status.innerText = "Dialing...";
            status.style.color = "var(--success-color)";
            setTimeout(() => { toggleClientDialPad(); }, 1500);
    } else {
        status.innerText = "No active call.";
        status.style.color = "var(--danger-color)";
    }
}

// --- Rating Logic ---
function showClientRatingModal() {
    document.getElementById('client-rating-modal').style.display = 'flex';
    setupClientStarRatings();
}

function setupClientStarRatings() {
    const ratingGroup = document.getElementById('client-rating-stars');
    if (!ratingGroup) return;
    
    const stars = ratingGroup.querySelectorAll('i');
    ratingGroup.dataset.rating = 0;

    stars.forEach(star => {
        star.onmouseover = () => {
            const value = star.dataset.value;
            stars.forEach(s => {
                s.classList.toggle('fas', s.dataset.value <= value);
                s.classList.toggle('far', s.dataset.value > value);
            });
        };

        star.onmouseout = () => {
            const selectedValue = ratingGroup.dataset.rating;
            stars.forEach(s => {
                s.classList.toggle('fas', s.dataset.value <= selectedValue);
                s.classList.toggle('far', s.dataset.value > selectedValue);
            });
        };

        star.onclick = () => {
            ratingGroup.dataset.rating = star.dataset.value;
        };
    });
}

function openRescheduleModal(apptId, interpreterId, currentTimestamp) {
    rescheduleApptId = apptId;
    rescheduleInterpreterId = interpreterId || null;

    const modal = document.getElementById('reschedule-modal');
    const dateInput = document.getElementById('resched-date');
    const timeInput = document.getElementById('resched-time');
    const reasonInput = document.getElementById('resched-reason');

    const dateObj = new Date(Number(currentTimestamp));

    if (dateInput && !isNaN(dateObj.getTime())) {
        dateInput.value = dateObj.toISOString().split('T')[0];
    }

    if (timeInput && !isNaN(dateObj.getTime())) {
        const hh = String(dateObj.getHours()).padStart(2, '0');
        const mm = String(dateObj.getMinutes()).padStart(2, '0');
        timeInput.value = `${hh}:${mm}`;
    }

    if (reasonInput) {
        reasonInput.value = '';
    }

    if (modal) {
        modal.style.display = 'flex';
    }
}

function closeRescheduleModal() {
    const modal = document.getElementById('reschedule-modal');
    if (modal) modal.style.display = 'none';

    rescheduleApptId = null;
    rescheduleInterpreterId = null;
}

    async function submitClientRating() {
    if (!lastEndedCallId) return;

    const rating = document.getElementById('client-rating-stars').dataset.rating;
    const comments = document.getElementById('client-rating-comments').value;

    if (rating == 0) {
        alert("Please select a star rating or click Skip.");
        return;
    }

    try {
        const res = await fetch(`/api/calls/${lastEndedCallId}/rating`, {
            method: 'POST',
            headers: authHeaders({
                'Content-Type': 'application/json'
            }),
            body: JSON.stringify({ rating, comments })
        });

        const result = await res.json().catch(() => ({}));

        if (!res.ok) {
            throw new Error(result.message || 'Failed to submit rating.');
        }

        alert("Thank you for your feedback!");
        await fetchClientHistory();
    } catch (e) {
        console.error("Error submitting rating:", e);
    }

    closeClientRatingModal();
}

function skipClientRating() {
    closeClientRatingModal();
}



// --- Schedule Appointment Logic ---
async function submitAppointment() {
    if (!USER_ID) {
        alert("You must be logged in to book an appointment.");
        return;
    }

    const confirmBtn = document.getElementById('confirm-booking-btn');

    const date = document.getElementById('sched-date')?.value;
    const time = document.getElementById('sched-time')?.value;
    const lang = document.getElementById('sched-lang')?.value;
    const interpreterId = document.getElementById('sched-interpreter')?.value || '';
    const notes = document.getElementById('sched-notes')?.value.trim() || '';
    const serviceType = document.getElementById('sched-type')?.value;
    const category = document.getElementById('sched-category')?.value;
    const duration = parseInt(document.getElementById('sched-duration')?.value, 10) || 30;
    const isRecurring = !!document.getElementById('sched-recurring')?.checked;
    const frequency = document.getElementById('sched-frequency')?.value || 'weekly';
    const occurrences = parseInt(document.getElementById('sched-occurrences')?.value, 10) || 1;
    const timezone = document.getElementById('sched-timezone')?.value || (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    const meetingLink = document.getElementById('sched-meeting-link')?.value.trim() || '';

    if (!date || !time || !lang || !serviceType || !category) {
        alert("Please select date, time, language, service type, and category.");
        return;
    }

    const baseDate = new Date(`${date}T${time}`);
    if (isNaN(baseDate.getTime())) {
        alert("Invalid appointment date/time.");
        return;
    }

    if (baseDate.getTime() < Date.now()) {
        alert("You cannot book an appointment in the past.");
        return;
    }

    try {
        if (confirmBtn) {
            confirmBtn.disabled = true;
            confirmBtn.innerText = 'Booking...';
            confirmBtn.style.opacity = '0.7';
            confirmBtn.style.pointerEvents = 'none';
        }

        let count = 1;
        if (isRecurring && occurrences > 1) {
            count = occurrences;
        }

        const recurringGroupId = isRecurring ? Date.now().toString() : null;
        let lastResult = {};

        for (let i = 0; i < count; i++) {
            const apptDate = new Date(baseDate);

            if (i > 0) {
                if (frequency === 'daily') apptDate.setDate(apptDate.getDate() + i);
                if (frequency === 'weekly') apptDate.setDate(apptDate.getDate() + (i * 7));
                if (frequency === 'monthly') apptDate.setMonth(apptDate.getMonth() + i);
            }

            const normalizedInterpreterId = String(interpreterId || '').trim();

            const apptData = {
                apptId: Math.floor(Math.random() * 1000000).toString(),
                clientId: USER_ID,
                language: lang,
                status: normalizedInterpreterId ? 'Pending Confirmation' : 'New',
                type: serviceType,
                category,
                duration,
                timestamp: apptDate.getTime(),
                notes: notes + (isRecurring ? ` (${i + 1}/${count})` : ''),
                timezone,
                meetingLink: meetingLink || null,
                assignedInterpreterId: normalizedInterpreterId || null,
                recurringGroupId: recurringGroupId || null
            };

            const response = await fetch('/api/appointments', {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders({
                    'Content-Type': 'application/json'
                }),
                body: JSON.stringify(apptData)
            });

            lastResult = await response.json().catch(() => ({}));

            if (!response.ok) {
                throw new Error(lastResult.message || 'Failed to create appointment.');
            }
        }

        await fetchClientAppointments(false);
        switchView('schedule', document.querySelector(`.nav-item[onclick*="'schedule'"]`));

        alert(
            lastResult.message ||
            (isRecurring
                ? `${count} recurring appointments scheduled successfully.`
                : 'Appointment request submitted successfully.')
        );

        const notesEl = document.getElementById('sched-notes');
        const recurringEl = document.getElementById('sched-recurring');
        const recurringOptionsEl = document.getElementById('recurring-options');
        const meetingLinkEl = document.getElementById('sched-meeting-link');

        if (notesEl) notesEl.value = '';
        if (recurringEl) recurringEl.checked = false;
        if (recurringOptionsEl) recurringOptionsEl.style.display = 'none';
        if (meetingLinkEl) meetingLinkEl.value = '';

    } catch (e) {
        console.error("Error booking:", e);
        alert("Booking failed: " + e.message);
    } finally {
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.innerText = 'Confirm Booking';
            confirmBtn.style.opacity = '1';
            confirmBtn.style.pointerEvents = 'auto';
        }
    }
}

function joinExternalAppointment(link) {
    const cleanLink = String(link || '').trim();
    if (!cleanLink) {
        alert('Meeting link is missing.');
        return;
    }

    window.open(cleanLink, '_blank', 'noopener,noreferrer');
}

function updateScheduleSummary() {
    const type = document.getElementById('sched-type').value;
    const category = document.getElementById('sched-category').value;
    const duration = document.getElementById('sched-duration').value;
    
    const summaryType = document.getElementById('summary-service-type');
    const summaryDuration = document.getElementById('summary-duration');
    
    if(summaryType) summaryType.innerHTML = `<i class="fas fa-headset"></i> ${category} - ${type}`;
    if(summaryDuration) summaryDuration.innerText = `${duration} Minutes`;
}


// --- Fetch Scheduled Appointments ---


function fetchClientHistory() {
    if (!USER_ID) return;

    const tbody = document.getElementById('client-history-body');
    if (!tbody) return;

    let hasLoadedHistoryOnce = false;
    let lastHistorySignature = '';

    function buildHistorySignature(rows) {
        try {
            return JSON.stringify(
                (Array.isArray(rows) ? rows : []).map(call => ({
                    id: String(call.callId || call.id || ''),
                    date: String(call.date || ''),
                    status: String(call.status || ''),
                    duration: String(call.duration || ''),
                    rating: String(call.rating || ''),
                    service: String(call.service || ''),
                    language: String(call.language || ''),
                    type: String(call.type || ''),
                    queueHold: String(call.queueHold || ''),
                    conf: String(call.conf || '')
                }))
            );
        } catch (_) {
            return String(Date.now());
        }
    }

    function renderHistoryRows(rows) {
        tbody.innerHTML = '';

        if (!rows.length) {
            tbody.innerHTML = '<tr><td colspan="10" style="text-align:center; color:#7f8c8d;">No call history found.</td></tr>';
            return;
        }

        rows.forEach(call => {
            const statusValue = String(call.status || '').toLowerCase();

            let statusBadge = '';
            if (statusValue === 'completed') {
                statusBadge = '<span class="status-badge status-completed">Completed</span>';
            } else if (statusValue === 'missed') {
                statusBadge = '<span class="status-badge status-new" style="background-color:#ffebee; color:#c62828;">Missed</span>';
            } else {
                statusBadge = `<span class="status-badge status-new">${call.status || 'Unknown'}</span>`;
            }

            const ratingHtml = call.rating && Number(call.rating) > 0
                ? `<span style="color:#f1c40f;"><i class="fas fa-star"></i> ${call.rating}</span>`
                : '-';

            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>#${String(call.callId || '').substring(0, 12)}</td>
                <td>${call.date || '-'}</td>
                <td>${call.duration || '00:00:00'}</td>
                <td>${statusBadge}</td>
                <td>${ratingHtml}</td>
                <td>${call.service || 'Unspecified'}</td>
                <td>${call.language || '-'}</td>
                <td>${call.type || '-'}</td>
                <td>${call.queueHold || '00:00:00'}</td>
                <td>${call.conf || '00:00:00'}</td>
            `;
            tbody.appendChild(tr);
        });
    }

    async function loadHistoryOnce({ silent = false } = {}) {
        try {
            if (!hasLoadedHistoryOnce && !silent) {
                tbody.innerHTML = '<tr><td colspan="10" style="text-align:center;">Loading history.</td></tr>';
            }

            const response = await fetch(`/api/clients/${USER_ID}/history`, {
                credentials: 'include',
                headers: authHeaders(),
                cache: 'no-store'
            });

            const snapshot = await response.json();

            if (!response.ok) {
                throw new Error(snapshot.message || 'Failed to load history.');
            }

            const nextHistoryData = Array.isArray(snapshot) ? snapshot : [];
            const nextSignature = buildHistorySignature(nextHistoryData);

            clientHistoryData = nextHistoryData;

            if (!hasLoadedHistoryOnce) {
                renderHistoryRows(clientHistoryData);
                hasLoadedHistoryOnce = true;
                lastHistorySignature = nextSignature;
                return;
            }

            if (nextSignature !== lastHistorySignature) {
                renderHistoryRows(clientHistoryData);
                lastHistorySignature = nextSignature;
            }
        } catch (e) {
            console.error('Error loading history:', e);

            if (!hasLoadedHistoryOnce) {
                tbody.innerHTML = '<tr><td colspan="10" style="text-align:center; color:red;">Failed to load history.</td></tr>';
            }
        }
    }

    loadHistoryOnce();

    if (clientHistoryInterval) clearInterval(clientHistoryInterval);
    clientHistoryInterval = setInterval(() => {
        loadHistoryOnce({ silent: true });
    }, 15000);
}


function sortAppointmentsByNewestPriority(appointments = []) {
    const priorityMap = {
        'new': 0,
        'pending confirmation': 1,
        'scheduled': 2
    };

    return [...appointments].sort((a, b) => {
        const statusA = String(a.status || '').trim().toLowerCase();
        const statusB = String(b.status || '').trim().toLowerCase();

        const priorityA = Object.prototype.hasOwnProperty.call(priorityMap, statusA) ? priorityMap[statusA] : 99;
        const priorityB = Object.prototype.hasOwnProperty.call(priorityMap, statusB) ? priorityMap[statusB] : 99;

        if (priorityA !== priorityB) return priorityA - priorityB;

        const timeA = Number(a.timestamp || 0);
        const timeB = Number(b.timestamp || 0);
        return timeA - timeB;
    });
}

let isFetchingClientAppointments = false;
let appointmentsPollingInterval = null;

async function fetchClientAppointments(startPolling = true) {
    if (!USER_ID || isFetchingClientAppointments) return;

    isFetchingClientAppointments = true;

    try {
        const response = await fetch(`/api/clients/${USER_ID}/appointments`, {
            credentials: 'include',
            headers: authHeaders(),
            cache: 'no-store'
        });

        const data = await response.json().catch(() => []);

        if (!response.ok) {
            throw new Error(data.message || 'Failed to load appointments.');
        }

        allAppointments = sortAppointmentsByNewestPriority(
            Array.isArray(data) ? data : []
        );

        filteredAppointments = [...allAppointments];

        if (currentApptPage < 1) currentApptPage = 1;
        renderAppointments();

        if (startPolling) {
            if (appointmentsPollingInterval) clearInterval(appointmentsPollingInterval);
            appointmentsPollingInterval = setInterval(() => {
                fetchClientAppointments(false);
            }, 5000);
        }
    } catch (e) {
        console.error('Error fetching client appointments:', e);
        allAppointments = [];
        filteredAppointments = [];

        const tbody = document.getElementById('client-appointments-body');
        if (tbody) {
            tbody.innerHTML = `
                <tr>
                    <td colspan="11" style="text-align:center; color:red; padding:18px;">
                        Failed to load appointments.
                    </td>
                </tr>
            `;
        }

        updateApptPaginationControls();
    } finally {
        isFetchingClientAppointments = false;
    }
}

function formatActualDurationSeconds(seconds) {
    const total = Number(seconds || 0);
    if (!Number.isFinite(total) || total <= 0) return '00:00:00';

    const h = Math.floor(total / 3600).toString().padStart(2, '0');
    const m = Math.floor((total % 3600) / 60).toString().padStart(2, '0');
    const s = Math.floor(total % 60).toString().padStart(2, '0');
    return `${h}:${m}:${s}`;
}

function formatAppointmentDuration(minutes) {
    const total = Number(minutes || 0);

    if (!Number.isFinite(total) || total <= 0) return '-';

    const hours = Math.floor(total / 60);
    const mins = total % 60;

    if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
    if (hours > 0) return `${hours}h`;
    return `${mins}m`;
}



function renderAppointments() {
    const tbody = document.getElementById('client-appointments-body');
    if (!tbody) return;

    tbody.innerHTML = '';

    if (!filteredAppointments || filteredAppointments.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="11" style="text-align:center; color:#7f8c8d; padding:18px;">
                    No upcoming appointments found.
                </td>
            </tr>
        `;
        updateApptPaginationControls();
        return;
    }

    const totalPages = Math.ceil(filteredAppointments.length / apptsPerPage) || 1;

    if (currentApptPage > totalPages) currentApptPage = totalPages;
    if (currentApptPage < 1) currentApptPage = 1;

    const startIndex = (currentApptPage - 1) * apptsPerPage;
    const paginatedAppts = filteredAppointments.slice(startIndex, startIndex + apptsPerPage);

    paginatedAppts.forEach(data => {
        const dateObj = new Date(Number(data.timestamp));
        const dateStr = isNaN(dateObj.getTime())
            ? '-'
            : `${dateObj.toLocaleDateString()}<br>${dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

        let statusBadge = '';
        let actionButtons = '';

        const statusValue = String(data.status || '').trim().toLowerCase();
        const sessionStatus = String(data.session_status || data.sessionStatus || '').trim().toLowerCase();
        const externalMeetingLink = String(data.meetingLink || data.meeting_link || '').trim();

        const isCompleted =
            statusValue === 'completed' ||
            sessionStatus === 'ended' ||
            sessionStatus === 'completed';

        if (isCompleted) {
            statusBadge = '<span class="status-badge status-completed">Completed</span>';
            actionButtons = `<span style="font-size:0.85rem; color:#7f8c8d; font-weight:600;">No actions</span>`;
        } else if (statusValue === 'new') {
            statusBadge = '<span class="status-badge status-new">Pending</span>';
            actionButtons += `<button class="appt-btn appt-btn-reschedule" onclick="openRescheduleModal('${data.id || data.apptId}', '${data.assignedInterpreterId || ''}', ${Number(data.timestamp) || 0})">Reschedule</button>`;
            actionButtons += `<button class="appt-btn appt-btn-cancel" onclick="cancelAppointment('${data.id || data.apptId}', '${data.assignedInterpreterId || ''}')">Cancel</button>`;
        } else if (statusValue === 'scheduled') {
            statusBadge = '<span class="status-badge status-scheduled">Accepted</span>';

            if (externalMeetingLink) {
                actionButtons += `<button class="appt-btn appt-btn-confirm" onclick="joinExternalAppointment('${externalMeetingLink.replace(/'/g, "\\'")}')">Join</button>`;
            } else {
                actionButtons += `<button class="appt-btn appt-btn-confirm" onclick="joinClientAppointment('${data.id || data.apptId}')">Join</button>`;
            }

            actionButtons += `<button class="appt-btn appt-btn-reschedule" onclick="openRescheduleModal('${data.id || data.apptId}', '${data.assignedInterpreterId || ''}', ${Number(data.timestamp) || 0})">Reschedule</button>`;
            actionButtons += `<button class="appt-btn appt-btn-cancel" onclick="cancelAppointment('${data.id || data.apptId}', '${data.assignedInterpreterId || ''}')">Cancel</button>`;
        } else if (statusValue === 'pending confirmation') {
            statusBadge = '<span class="status-badge status-new">Action Required</span>';
            actionButtons += `<button class="appt-btn appt-btn-confirm" onclick="openInterpreterSelectionModal('${data.id || data.apptId}')">Choose Interpreter</button>`;
            actionButtons += `<button class="appt-btn appt-btn-reschedule" onclick="openRescheduleModal('${data.id || data.apptId}', '${data.assignedInterpreterId || ''}', ${Number(data.timestamp) || 0})">Reschedule</button>`;
            actionButtons += `<button class="appt-btn appt-btn-cancel" onclick="cancelAppointment('${data.id || data.apptId}', '${data.assignedInterpreterId || ''}')">Cancel</button>`;
        } else {
            statusBadge = `<span class="status-badge">${data.status || 'Unknown'}</span>`;
            actionButtons = `<span style="font-size:0.85rem; color:#7f8c8d; font-weight:600;">No actions</span>`;
        }

        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><span class="appt-meta-main">#${data.apptId || data.id || 'N/A'}</span></td>
            <td><span class="appt-meta-main">${dateStr}</span></td>
            <td><span class="appt-meta-main">${data.language || '-'}</span></td>
            <td><span class="appt-interpreter-name">${data.interpreterPublicId || data.assignedInterpreterId || 'Pending.'}</span></td>
            <td><span class="appt-meta-main">${data.clientRating || data.interpreterRating || '-'}</span></td>
            <td>
                <span class="appt-meta-main">${data.type || '-'}</span>
                <span class="appt-meta-sub">${data.category || '-'}</span>
            </td>
            <td><span class="appt-meta-main">${formatAppointmentDuration(data.duration)}</span></td>
            <td><span class="appt-meta-main">${data.actualDuration || formatActualDurationSeconds(data.actualDurationSeconds)}</span></td>
            <td>${statusBadge}</td>
            <td><div class="appt-notes">${data.notes || '-'}</div></td>
            <td><div class="appt-action-group">${actionButtons}</div></td>
        `;
        tbody.appendChild(tr);
    });

    updateApptPaginationControls();
}


async function openInterpreterSelectionModal(apptId) {
    const modal = document.getElementById('interpreter-selection-modal');
    const list = document.getElementById('interpreter-selection-list');

    if (!modal || !list) return;

    modal.style.display = 'flex';
    list.innerHTML = `<p style="text-align:center; color:#7f8c8d;">Loading accepted interpreters...</p>`;

    try {
        const response = await fetch(`/api/appointments/${apptId}/interpreter-responses`, {
    credentials: 'include',
    headers: authHeaders(),
    cache: 'no-store'
});

        const interpreters = await response.json().catch(() => []);

        if (!response.ok) {
            throw new Error(interpreters.message || 'Failed to load accepted interpreters.');
        }

        if (!Array.isArray(interpreters) || interpreters.length === 0) {
            list.innerHTML = `<p style="text-align:center; color:#7f8c8d;">No interpreters have accepted this appointment yet.</p>`;
            return;
        }

        list.innerHTML = interpreters.map(it => `
    <div class="interpreter-option-card">
        <div class="interpreter-option-info">
            <h4>Interpreter ID</h4>
            <p><strong>ID:</strong> ${it.interpreterId || it.interpreterDbId || '-'}</p>
        </div>

        <button
            class="appt-btn appt-btn-confirm"
            onclick="confirmAppointmentInterpreter('${apptId}', '${it.interpreterDbId}')">
            Confirm
        </button>
    </div>
`).join('');
    } catch (e) {
        console.error('Open interpreter selection error:', e);
        list.innerHTML = `<p style="text-align:center; color:red;">Failed to load interpreters: ${e.message}</p>`;
    }
}


async function joinClientAppointment(apptId) {
    try {
        const response = await fetch(`/api/appointments/${apptId}/client-join`, {
    method: 'POST',
    credentials: 'include',
    headers: authHeaders({
        'Content-Type': 'application/json'
    })
});

        const result = await response.json().catch(() => ({}));

        if (!response.ok) {
            throw new Error(result.message || 'Failed to join appointment.');
        }

        const wantsVideo = !!result.wantsVideo;

        activeAppointmentId = result.appointmentId || apptId;
        activeCallId = result.callId;
        isSupportCall = false;
        clientUiConnected = false;
        handledInterpreterRequestAt = null;

        stopStreamSafely(localStream);
        localStream = await ensureClientLocalStream(wantsVideo);

        const waitingModal = document.getElementById('client-call-status');
        const statusMsg = document.getElementById('status-message');
        const preview = document.getElementById('client-preview-video');

        if (preview) {
            preview.srcObject = localStream;
            preview.muted = true;
            preview.autoplay = true;
            preview.playsInline = true;
            preview.style.display = wantsVideo ? 'block' : 'none';
            preview.play().catch(() => {});
        }

        if (waitingModal) waitingModal.style.display = 'flex';
        if (statusMsg) {
            statusMsg.innerHTML = '<i class="fas fa-clock"></i> You joined the appointment. Waiting for the other participant...';
            statusMsg.style.color = '';
        }

        startClientAppointmentJoinPolling(wantsVideo);
    } catch (e) {
        console.error('Join client appointment error:', e);
        alert('Failed to join appointment: ' + e.message);
    }
}


function startClientAppointmentJoinPolling(wantsVideo) {
    if (activeAppointmentJoinPoll) {
        clearInterval(activeAppointmentJoinPoll);
        activeAppointmentJoinPoll = null;
    }

    activeAppointmentJoinPoll = setInterval(async () => {
        if (!activeAppointmentId || clientCallPollInFlight) return;

        clientCallPollInFlight = true;

        try {
            const response = await fetch(`/api/appointments/${activeAppointmentId}/join-state`, {
    credentials: 'include',
    headers: authHeaders(),
    cache: 'no-store'
});

            const data = await response.json().catch(() => ({}));
            if (!response.ok) return;

            const statusMsg = document.getElementById('status-message');
            const sessionStatus = String(data.sessionStatus || '').toLowerCase();
            

            if (data.call && data.call.id) {
                activeCallId = data.call.id;
            } else if (data.callId) {
                activeCallId = data.callId;
            }

            if (data.call && ['completed', 'cancelled', 'ended', 'rejected'].includes(String(data.call.status || '').toLowerCase())) {
                clearInterval(activeAppointmentJoinPoll);
                activeAppointmentJoinPoll = null;
                endClientCall(true);
                return;
            }

            if (data.call && data.call.offer) {
                const parsedOffer =
                    typeof data.call.offer === 'string'
                        ? JSON.parse(data.call.offer)
                        : data.call.offer;

                const incomingOfferSdp = JSON.stringify(parsedOffer);
                const currentOfferSdp = peerConnection?.currentRemoteDescription
                    ? JSON.stringify(peerConnection.currentRemoteDescription)
                    : null;

                if (!peerConnection) {
                    await handleVideoOffer(
                        parsedOffer,
                        `/api/calls/${activeCallId}/answer`,
                        wantsVideo
                    );
                } else if (incomingOfferSdp !== currentOfferSdp) {
                    resetClientPeerConnectionOnly();
                    localStream = await ensureClientLocalStream(wantsVideo);

                    await handleVideoOffer(
                        parsedOffer,
                        `/api/calls/${activeCallId}/answer`,
                        wantsVideo
                    );
                }
            } else if (statusMsg && !clientUiConnected) {
                statusMsg.innerHTML = '<i class="fas fa-clock"></i> You joined the appointment. Waiting for the other participant...';
                statusMsg.style.color = '';
            }

            if (sessionStatus === 'completed') {
                clearInterval(activeAppointmentJoinPoll);
                activeAppointmentJoinPoll = null;
                endClientCall(true);
            }
        } catch (e) {
            console.error('Client appointment join poll error:', e);
        } finally {
            clientCallPollInFlight = false;
        }
    }, 250);
}


function closeInterpreterSelectionModal() {
    const modal = document.getElementById('interpreter-selection-modal');
    const list = document.getElementById('interpreter-selection-list');

    if (modal) modal.style.display = 'none';
    if (list) list.innerHTML = '';
}


async function confirmAppointmentInterpreter(apptId, interpreterId) {
    try {
        const response = await fetch(`/api/appointments/${apptId}/select-interpreter`, {
    method: 'POST',
    credentials: 'include',
    headers: authHeaders({
        'Content-Type': 'application/json'
    }),
    body: JSON.stringify({ interpreterId })
});

        const result = await response.json().catch(() => ({}));

        if (!response.ok) {
            throw new Error(result.message || 'Failed to confirm interpreter.');
        }

        closeInterpreterSelectionModal();
        alert('Appointment confirmed successfully.');
        await fetchClientAppointments();
    } catch (e) {
        console.error('Confirm appointment interpreter error:', e);
        alert('Failed to confirm interpreter: ' + e.message);
    }
}

function interpreterHasAppointmentPermission(interpreter, apptType, apptCategory) {
    const permissions = normalizePermissions(interpreter.permissions);

    const normalizedType = String(apptType || '').trim().toLowerCase();
    const normalizedCategory = String(apptCategory || '').trim().toLowerCase();

    if (normalizedType === 'video' || normalizedType === 'vri') {
        if (!permissions.scheduledVideoCall) return false;
    } else if (normalizedType === 'audio' || normalizedType === 'opi') {
        if (!permissions.scheduledAudioCall) return false;
    } else if (normalizedType === 'onsite' || normalizedType === 'osi') {
        if (!permissions.scheduledOnsite) return false;
    }

    if (normalizedCategory === 'medical' && !permissions.medical) return false;
    if (normalizedCategory === 'legal' && !permissions.legal) return false;
    if (normalizedCategory === 'asl' && !permissions.asl) return false;

    return true;
}

function updateApptPaginationControls() {
    const totalPages = Math.ceil(filteredAppointments.length / apptsPerPage) || 1;
    const pageIndicator = document.getElementById('appt-page-indicator');
    const btnPrev = document.getElementById('btn-appt-prev');
    const btnNext = document.getElementById('btn-appt-next');

    if (pageIndicator) pageIndicator.innerText = `Page ${currentApptPage} of ${totalPages}`;
    
    if (btnPrev) {
        btnPrev.disabled = currentApptPage === 1;
        btnPrev.style.opacity = currentApptPage === 1 ? '0.5' : '1';
    }
    
    if (btnNext) {
        btnNext.disabled = currentApptPage === totalPages;
        btnNext.style.opacity = currentApptPage === totalPages ? '0.5' : '1';
    }
}

function changeApptPage(direction) {
    currentApptPage += direction;
    renderAppointments();
}

function filterAppointments(resetPage = true) {
    const searchInput = document.getElementById('appt-search');
    const searchTerm = searchInput ? searchInput.value.toLowerCase() : '';
    
    if (!searchTerm) {
        filteredAppointments = [...allAppointments];
    } else {
        filteredAppointments = allAppointments.filter(appt => 
            (appt.apptId && appt.apptId.toString().toLowerCase().includes(searchTerm)) ||
            (appt.language && appt.language.toLowerCase().includes(searchTerm))
        );
    }
    
    if (resetPage) currentApptPage = 1;
    renderAppointments();
}

function exportAppointmentsCSV() {
    if (!filteredAppointments || filteredAppointments.length === 0) {
        alert("No appointments to export.");
        return;
    }

    const headers = ["Appt ID", "Date", "Time", "Language", "Interpreter", "Service Type", "Status", "Notes"];
    const csvRows = [headers.join(",")];

    filteredAppointments.forEach(appt => {
        const dateObj = new Date(appt.timestamp);
        const date = dateObj.toLocaleDateString();
        const time = dateObj.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
        
        const row = [
            `"${appt.apptId || ''}"`,
            `"${date}"`,
            `"${time}"`,
            `"${appt.language || ''}"`,
            `"${appt.interpreterName || 'Pending...'}"`,
            `"${(appt.category ? appt.category + ' - ' : '') + (appt.type || '')}"`,
            `"${appt.status || ''}"`,
            `"${(appt.notes || '').replace(/"/g, '""')}"` // Escape quotes in notes
        ];
        csvRows.push(row.join(","));
    });

    const csvString = csvRows.join("\n");
    const blob = new Blob([csvString], { type: "text/csv" });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.setAttribute("hidden", "");
    a.setAttribute("href", url);
    a.setAttribute("download", "scheduled_appointments.csv");
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

async function confirmAppointment(apptId, interpreterId) {
    try {
        const response = await fetch(`/api/appointments/${apptId}/confirm`, {
            method: 'POST',
            credentials: 'include',
            headers: authHeaders()
        });

        const result = await response.json().catch(() => ({}));

        if (!response.ok) throw new Error(result.message || 'Failed to confirm appointment.');

        alert("Appointment confirmed successfully!");
        fetchClientAppointments();
    } catch (e) {
        console.error("Error confirming appointment:", e);
        alert("Failed to confirm appointment.");
    }
}


async function cancelAppointment(apptId, interpreterId) {
    if (!confirm("Are you sure you want to cancel this appointment?")) return;

    try {
        const response = await fetch(`/api/appointments/${apptId}`, {
            method: 'DELETE',
            credentials: 'include',
            headers: authHeaders()
        });

        const result = await response.json().catch(() => ({}));

        if (!response.ok) throw new Error(result.message || 'Failed to cancel appointment.');

        alert("Appointment cancelled.");
        fetchClientAppointments();
    } catch (e) {
        console.error("Error cancelling:", e);
        alert("Failed to cancel appointment.");
    }
}

// --- Reschedule Logic ---
async function submitReschedule() {
    const date = document.getElementById('resched-date').value;
    const time = document.getElementById('resched-time').value;
    const reason = document.getElementById('resched-reason').value.trim();

    if (!date || !time) {
        alert("Please select a valid date and time.");
        return;
    }

    const newDate = new Date(`${date}T${time}`);
    if (newDate < new Date()) {
        alert("Cannot reschedule to a past date or time.");
        return;
    }

    if (rescheduleApptId) {
        try {
            const response = await fetch(`/api/appointments/${rescheduleApptId}/reschedule`, {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders({
                    'Content-Type': 'application/json'
                }),
                body: JSON.stringify({ date, time, reason })
            });

            const result = await response.json().catch(() => ({}));

            if (!response.ok) throw new Error(result.message || 'Failed to reschedule.');

            alert("Appointment rescheduled. Status reset to Pending.");
            closeRescheduleModal();
            fetchClientAppointments();
        } catch (e) {
            console.error("Reschedule error:", e);
            alert("Failed to reschedule.");
        }
    }
}

// --- Billing Logic ---
async function fetchClientBilling() {
    if (!USER_ID) return;

    try {
                const res = await fetch(`/api/billing/${USER_ID}`, {
            credentials: 'include',
            headers: authHeaders(),
            cache: 'no-store'
        });

        if (!res.ok) throw new Error('Failed to load billing');

        const data = await res.json();

        if (data.current) {
            document.getElementById('bill-current-due').innerText = `$${Number(data.current.totalDue || 0).toFixed(2)}`;
            document.getElementById('bill-talk-time').innerText = `${Number(data.current.talkTimeMinutes || 0).toFixed(2)}m`;
            document.getElementById('bill-last-payment').innerText = `$${Number(data.current.lastPaymentAmount || 0).toFixed(2)}`;
        }

        const tbody = document.getElementById('client-billing-body');
        if (tbody && Array.isArray(data.invoices)) {
            tbody.innerHTML = '';

            if (data.invoices.length === 0) {
                tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color:#7f8c8d;">No invoices found.</td></tr>';
                return;
            }

            data.invoices.forEach(inv => {
                const paid = String(inv.status || '').toLowerCase() === 'paid';
                const statusBadge = paid
                    ? '<span class="status-badge status-completed">Paid</span>'
                    : '<span class="status-badge status-new">Unpaid</span>';

                const tr = document.createElement('tr');
                tr.innerHTML = `
                    <td>${inv.id || '-'}</td>
                    <td>${inv.date ? new Date(inv.date).toLocaleDateString() : '-'}</td>
                    <td>$${Number(inv.amount || 0).toFixed(2)}</td>
                    <td>${statusBadge}</td>
                    
                `;
                tbody.appendChild(tr);
            });
        }
    } catch (e) {
        console.error('Error fetching billing:', e);
        document.getElementById('bill-current-due').innerText = '$0.00';
        document.getElementById('bill-talk-time').innerText = '0m';
        document.getElementById('bill-last-payment').innerText = '$0.00';
    }
}

async function toggleClientInvoiceStatus(invoiceDbId, alreadyPaid) {
    if (!invoiceDbId) return;
    if (alreadyPaid) {
        alert('This invoice is already completed.');
        return;
    }

    try {
        const res = await fetch(`/api/invoices/${invoiceDbId}/status`, {
            method: 'PATCH',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ status: 'Paid' })
        });

        const result = await res.json().catch(() => ({}));

        if (!res.ok || !result.success) {
            throw new Error(result.message || 'Failed to update invoice.');
        }

        await fetchClientBilling();
        alert('Invoice marked as complete.');
    } catch (e) {
        console.error('Invoice status update error:', e);
        alert('Failed to update invoice: ' + e.message);
    }
}

// --- History Logic ---


function exportClientHistoryCSV() {
    if (!clientHistoryData || clientHistoryData.length === 0) {
        alert("No history to export.");
        return;
    }

    const headers = [
        "Call ID",
        "Date & Time",
        "Duration",
        "Status",
        "Rating",
        "Service",
        "Language",
        "Type",
        "Queue/Hold",
        "Conf. Duration"
    ];

    const csvRows = [headers.join(",")];

    clientHistoryData.forEach(call => {
        const row = [
            `"${call.callId || ''}"`,
            `"${call.date || ''}"`,
            `"${call.duration || '00:00:00'}"`,
            `"${call.status || ''}"`,
            `"${call.rating || '-'}"`,
            `"${call.service || '-'}"`,
            `"${call.language || '-'}"`,
            `"${call.type || '-'}"`,
            `"${call.queueHold || '00:00:00'}"`,
            `"${call.conf || '00:00:00'}"`
        ];
        csvRows.push(row.join(","));
    });

    const csvString = csvRows.join("\n");
    const blob = new Blob([csvString], { type: "text/csv" });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.setAttribute("hidden", "");
    a.setAttribute("href", url);
    a.setAttribute("download", "call_history.csv");
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

// --- Profile Logic ---
const DEFAULT_CLIENT_AVATAR =
    "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 80 80'><circle cx='40' cy='40' r='40' fill='%23eef3f8'/><circle cx='40' cy='30' r='14' fill='%2390a4b8'/><path d='M16 66c4-12 16-18 24-18s20 6 24 18' fill='%2390a4b8'/></svg>";

function getClientPhotoSrc(photoURL) {
    const resolved = resolveFileUrl(photoURL);
    return resolved || DEFAULT_CLIENT_AVATAR;
}

function getFirstExistingElement(ids = []) {
    for (const id of ids) {
        const el = document.getElementById(id);
        if (el) return el;
    }
    return null;
}



function syncClientSidebar() {
    const nameText = CLIENT_PROFILE?.name || 'Client';
    const idText = getClientPublicId() || '---';
    const photoSrc = getClientPhotoSrc(CLIENT_PROFILE?.photoURL);

    const sidebarName = getFirstExistingElement([
        'sidebar-client-name',
        'sidebar-profile-name',
        'client-sidebar-name'
    ]);

    const sidebarId = getFirstExistingElement([
        'sidebar-client-id',
        'sidebar-profile-id',
        'client-sidebar-id'
    ]);

    const headerName = getFirstExistingElement([
        'header-client-name',
        'topbar-client-name'
    ]);

    const sidebarImg = getFirstExistingElement([
        'sidebar-profile-img',
        'sidebar-client-photo',
        'client-sidebar-photo'
    ]);

    const previewImg = getFirstExistingElement([
        'client-profile-preview',
        'profile-preview-img'
    ]);

    if (sidebarName) sidebarName.textContent = nameText;
    if (sidebarId) sidebarId.textContent = `Client ID: ${idText}`;
    if (headerName) headerName.textContent = nameText;
    if (sidebarImg) sidebarImg.src = photoSrc;
    if (previewImg) previewImg.src = photoSrc;
}



async function loadClientProfile() {
    if (!USER_ID) return;

    try {
        const response = await fetch(`/api/clients/${USER_ID}`, {
            method: 'GET',
            credentials: 'include',
            headers: authHeaders({
                'Content-Type': 'application/json'
            })
        });

        const data = await response.json().catch(() => null);

        if (!response.ok) {
            throw new Error(data?.message || 'Profile fetch failed');
        }

        CLIENT_PROFILE = data || {};
        CLIENT_PROFILE.clientId =
            CLIENT_PROFILE.clientId ||
            CLIENT_PUBLIC_ID ||
            sessionStorage.getItem('clientPublicId') ||
            '';

        if (CLIENT_PROFILE.clientId) {
            CLIENT_PUBLIC_ID = CLIENT_PROFILE.clientId;
            sessionStorage.setItem('clientPublicId', CLIENT_PROFILE.clientId);
        }

        const hiddenPhotoPath = document.getElementById('client-profile-photo-path');
        if (hiddenPhotoPath) {
            hiddenPhotoPath.value = CLIENT_PROFILE.photoURL || '';
        }

        syncClientSidebar();
        loadClientProfileForEdit();
    } catch (e) {
        console.error('Error loading client profile:', e);

        CLIENT_PROFILE = CLIENT_PROFILE || {};
        CLIENT_PROFILE.clientId =
            CLIENT_PROFILE.clientId ||
            CLIENT_PUBLIC_ID ||
            sessionStorage.getItem('clientPublicId') ||
            '';

        if (CLIENT_PROFILE.clientId) {
            CLIENT_PUBLIC_ID = CLIENT_PROFILE.clientId;
            sessionStorage.setItem('clientPublicId', CLIENT_PROFILE.clientId);
        }

        syncClientSidebar();
    }
}




function previewClientProfileImage(input) {
    if (input?.files?.[0]) {
        const file = input.files[0];
        const objectUrl = URL.createObjectURL(file);

        const previewImg = getFirstExistingElement(['client-profile-preview', 'profile-preview-img']);
        const sidebarImg = getFirstExistingElement(['sidebar-profile-img', 'sidebar-client-photo', 'client-sidebar-photo']);

        if (previewImg) previewImg.src = objectUrl;
        if (sidebarImg) sidebarImg.src = objectUrl;
        return;
    }

    syncClientSidebar();
}



function loadClientProfileForEdit() {
    if (!CLIENT_PROFILE) return;

    const displayName = document.getElementById('profile-display-name');
    const displayId = document.getElementById('profile-display-id');
    const nameInput = document.getElementById('client-profile-name');
    const emailInput = document.getElementById('client-profile-email');
    const phoneInput = document.getElementById('client-profile-phone');
    const addressInput = document.getElementById('client-profile-address');
    const notesInput = document.getElementById('client-profile-notes');

    const publicId = getClientPublicId();

    if (displayName) displayName.innerText = CLIENT_PROFILE.name || 'Client';
    if (displayId) displayId.innerText = `ID: ${publicId || '---'}`;

    if (nameInput) nameInput.value = CLIENT_PROFILE.name || '';
    if (emailInput) emailInput.value = CLIENT_PROFILE.email || '';
    if (phoneInput) phoneInput.value = CLIENT_PROFILE.phone || '';

    let addressValue = '';
    if (typeof CLIENT_PROFILE.address === 'string') {
        addressValue = CLIENT_PROFILE.address;
    } else if (CLIENT_PROFILE.address && typeof CLIENT_PROFILE.address === 'object') {
        addressValue =
            CLIENT_PROFILE.address.street ||
            CLIENT_PROFILE.address.address ||
            CLIENT_PROFILE.address.line1 ||
            '';
    }

    if (addressInput) addressInput.value = addressValue;
    if (notesInput) notesInput.value = CLIENT_PROFILE.notes || '';

    syncClientSidebar();
}

window.loadClientProfileForEdit = loadClientProfileForEdit;




async function uploadClientProfilePhotoIfNeeded() {
    const fileInput = document.getElementById('client-profile-upload');
    const file = fileInput?.files?.[0];
    const hiddenPhotoPath = document.getElementById('client-profile-photo-path');

    if (!file) {
        return hiddenPhotoPath?.value?.trim() || String(CLIENT_PROFILE?.photoURL || '').trim();
    }

    const formData = new FormData();
    formData.append('photo', file);

    const response = await fetch(`/api/clients/${USER_ID}/photo`, {
        method: 'POST',
       credentials: 'include',
        body: formData
    });

    const rawText = await response.text();
    let result = {};

    try {
        result = rawText ? JSON.parse(rawText) : {};
    } catch {
        throw new Error(rawText || 'Invalid photo upload response');
    }

    if (!response.ok || !result.success) {
        throw new Error(result.message || 'Failed to upload profile photo.');
    }

    const publicUrl = String(result.photoURL || '').trim();

    if (hiddenPhotoPath) hiddenPhotoPath.value = publicUrl;

    const previewImg = getFirstExistingElement(['client-profile-preview', 'profile-preview-img']);
    const sidebarImg = getFirstExistingElement(['sidebar-profile-img', 'sidebar-client-photo', 'client-sidebar-photo']);

    if (previewImg && publicUrl) previewImg.src = publicUrl;
    if (sidebarImg && publicUrl) sidebarImg.src = publicUrl;

    if (fileInput) fileInput.value = '';

    return publicUrl;
}



async function saveClientProfile() {
    if (!USER_ID) {
        alert('You must be logged in.');
        return;
    }

    const btn = document.querySelector('button[onclick="saveClientProfile()"]');
    const originalText = btn ? btn.textContent : 'Save Changes';

    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Saving...';
    }

    try {
        const name = document.getElementById('client-profile-name')?.value.trim() || '';
        const email = document.getElementById('client-profile-email')?.value.trim() || '';
        const phone = document.getElementById('client-profile-phone')?.value.trim() || '';
        const addressText = document.getElementById('client-profile-address')?.value.trim() || '';
        const notes = document.getElementById('client-profile-notes')?.value.trim() || '';
        const hiddenPhotoPath = document.getElementById('client-profile-photo-path');

        const noteWordCount = notes ? notes.split(/\s+/).filter(Boolean).length : 0;
        if (noteWordCount > 500) {
            throw new Error('Notes cannot exceed 500 words.');
        }

        const uploadedPhotoUrl = await uploadClientProfilePhotoIfNeeded();

        const payload = {
            name,
            email,
            phone,
            address: addressText,
            notes,
            photoURL: uploadedPhotoUrl || hiddenPhotoPath?.value?.trim() || CLIENT_PROFILE?.photoURL || ''
        };

        const response = await fetch(`/api/clients/${USER_ID}`, {
    method: 'PUT',
    credentials: 'include',
    headers: authHeaders({
        'Content-Type': 'application/json'
    }),
    body: JSON.stringify(payload)
});

        const rawText = await response.text();
        let result = {};

        try {
            result = rawText ? JSON.parse(rawText) : {};
        } catch {
            throw new Error(rawText || 'Invalid save profile response');
        }

        if (!response.ok || !result.success) {
            throw new Error(result.message || 'Failed to save profile.');
        }

        CLIENT_PROFILE = {
    ...CLIENT_PROFILE,
    ...(result.updatedUser || {}),
    clientId:
        result.updatedUser?.clientId ||
        CLIENT_PROFILE?.clientId ||
        CLIENT_PUBLIC_ID ||
        sessionStorage.getItem('clientPublicId') ||
        ''
};

if (CLIENT_PROFILE.clientId) {
    CLIENT_PUBLIC_ID = CLIENT_PROFILE.clientId;
    sessionStorage.setItem('clientPublicId', CLIENT_PROFILE.clientId);
}

if (hiddenPhotoPath) {
    hiddenPhotoPath.value = CLIENT_PROFILE.photoURL || '';
}

syncClientSidebar();

if (typeof window.loadClientProfileForEdit === 'function') {
    window.loadClientProfileForEdit();
}

        alert('Profile updated successfully.');
    } catch (e) {
        console.error('Error saving profile:', e);
        alert('Failed to update profile: ' + e.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = originalText;
        }
    }
}



function getClientPublicId() {
    return String(
        CLIENT_PROFILE?.clientId ||
        CLIENT_PUBLIC_ID ||
        sessionStorage.getItem('clientPublicId') ||
        ''
    ).trim();
}


 
async function changeClientPassword() {
    const newPass = document.getElementById('client-new-password').value;
    const confirmPass = document.getElementById('client-confirm-password').value;

    if (!newPass) {
        alert('Please enter a new password.');
        return;
    }

    if (newPass !== confirmPass) {
        alert('Passwords do not match.');
        return;
    }

    if (!USER_ID) {
        alert('You must be logged in.');
        return;
    }

    try {
        const response = await fetch('/api/auth/change-password', {
            method: 'POST',
            headers: authHeaders({
                'Content-Type': 'application/json'
            }),
            body: JSON.stringify({ newPassword: newPass })
        });

        const result = await response.json().catch(() => ({}));

        if (!response.ok) {
            throw new Error(result.message || 'Failed to update password.');
        }

        alert('Password updated successfully.');
        document.getElementById('client-new-password').value = '';
        document.getElementById('client-confirm-password').value = '';
    } catch (error) {
        console.error('Error updating password:', error);
        alert('Error: ' + error.message);
    }
}


function checkPasswordStrength(password, prefix) {
    const bar = document.querySelector(`#${prefix}-strength-bar div`);
    const text = document.getElementById(`${prefix}-strength-text`);
    
    let strength = 0;
    if (password.length >= 8) strength++;
    if (password.length >= 12) strength++;
    if (password.match(/[a-z]/)) strength++;
    if (password.match(/[A-Z]/)) strength++;
    if (password.match(/[0-9]/)) strength++;
    if (password.match(/[^a-zA-Z0-9]/)) strength++;

    let color = '#e74c3c'; // Red
    let label = '';
    let width = '0%';

    if (password.length > 0) {
        if (strength < 3) { width = '33%'; color = '#e74c3c'; label = 'Weak'; }
        else if (strength < 5) { width = '66%'; color = '#f1c40f'; label = 'Medium'; }
        else { width = '100%'; color = '#2ecc71'; label = 'Strong'; }
    } else {
        label = '';
    }

    bar.style.width = width;
    bar.style.backgroundColor = color;
    text.innerText = label;
    text.style.color = color;
}

async function submitSupportTicket() {
    const subject = document.getElementById('support-subject').value;
    const message = document.getElementById('support-message').value;

    if (!message.trim()) {
        alert('Please enter a message.');
        return;
    }

    if (!USER_ID) {
        alert('You must be logged in to submit a ticket.');
        return;
    }

    const btn = document.querySelector('button[onclick="submitSupportTicket()"]');
    if (btn) {
        btn.innerText = 'Sending...';
        btn.disabled = true;
    }

    try {
        const response = await fetch('/api/support', {
            method: 'POST',
            headers: authHeaders({
                'Content-Type': 'application/json'
            }),
            body: JSON.stringify({ clientId: USER_ID, subject, message })
        });

        const result = await response.json().catch(() => ({}));

        if (!response.ok) {
            throw new Error(result.message || `Failed to submit ticket. Server returned ${response.status}`);
        }

        alert('Support ticket created successfully. Our team will respond via email.');
        document.getElementById('support-message').value = '';
    } catch (e) {
        console.error('Error submitting ticket:', e);
        alert('Error submitting ticket: ' + e.message);
    } finally {
        if (btn) {
            btn.innerText = 'Submit Ticket';
            btn.disabled = false;
        }
    }
}

async function initiateSupportCall() {
    if (!USER_ID) {
        alert("You must be logged in to call support.");
        return;
    }

    // Pre-call Permission Step: Request Camera/Mic access immediately
   try {
    localStream = await tryGetUserMediaWithFallbacks(true);
    const preview = document.getElementById('client-preview-video');
    if (preview) {
        preview.srcObject = localStream;
        preview.muted = true;
        preview.autoplay = true;
        preview.playsInline = true;
        preview.play().catch(() => {});
    }
} catch (e) {
    console.error('Support call media permission error:', e);
    alert("Camera and Microphone access is required to call support.\nPlease allow access in your browser settings.");
    return;
}

    console.log(localStream.getVideoTracks());

    isSupportCall = true;
    // Ensure clean state for WebRTC
    if (peerConnection) {
        peerConnection.close();
        peerConnection = null;
    }

    const statusDiv = document.getElementById('client-call-status');
    const statusMsg = document.getElementById('status-message');
    const statusDetails = document.getElementById('status-details');
    
    statusDiv.style.display = 'flex';
    statusMsg.innerHTML = '<i class="fas fa-phone-volume"></i> Calling Support...';
    if (statusDetails) statusDetails.innerText = 'Waiting for a manager to accept...';

    try {
        const response = await fetch('/api/calls/support', { 
    method: 'POST',
    credentials: 'include',
    headers: authHeaders({
        'Content-Type': 'application/json'
    }),
    body: JSON.stringify({ clientId: USER_ID }) 
});
        const resData = await response.json();
        activeCallId = resData.callId;

        // Polling for status from the correct endpoint
        callListenerUnsubscribe = setInterval(async () => {
            if (!activeCallId) {
                clearInterval(callListenerUnsubscribe);
                return;
            }
            try {
                // Poll the support_calls table via its dedicated endpoint
                const poll = await fetch(`/api/support/calls/${activeCallId}`, {
    credentials: 'include',
    headers: authHeaders(),
    cache: 'no-store'
});
                if (!activeCallId) return;
                if (!poll.ok) {
                    console.error(`Polling failed with status: ${poll.status}`);
                    return; // Skip this iteration on server error
                }
                const data = await poll.json();
                if (!activeCallId) return;

                if (data.status === 'active') {
                    statusMsg.innerHTML = '<i class="fas fa-check-circle"></i> Connected to Manager!';
                    statusMsg.style.color = '#27ae60';
                    playConnectionSound();
                    
                    // When manager accepts, they send an offer. Client needs to handle it.
                    if (data.offer && !peerConnection) {
                        // The offer is a stringified JSON, need to parse it.
                        const offer = typeof data.offer === 'string' ? JSON.parse(data.offer) : data.offer;
                        handleVideoOffer(offer, `/api/support/calls/${activeCallId}/answer`, true);
                    }
                } else if (data.status === 'completed' || data.status === 'rejected' || data.status === 'missed') {
                    endClientCall();
                }
            } catch (e) {
                console.error("Error during call status polling:", e);
                // Do not clear interval, allow it to retry on the next iteration
            }
        }, 2000);
    } catch (e) {
        console.error("Error calling support:", e);
        alert("Failed to initiate support call.");
        statusDiv.style.display = 'none';
    }
}

// --- Pre-Call Checklist Logic ---
function showPreCallChecklist(lang, type) {
    checklistLang = lang;
    checklistType = type;

    const modal = document.getElementById('checklist-modal');
    const errorDiv = document.getElementById('checklist-error');

    if (!modal) {
        console.error('Checklist modal not found.');
        requestImmediateCall(lang, type, false);
        return;
    }

    if (errorDiv) errorDiv.style.display = 'none';

    document.querySelectorAll('input[name="checklist"]').forEach(cb => {
        cb.checked = false;
    });

    const dialOut = document.getElementById('dial-out-needed');
    if (dialOut) dialOut.checked = false;

    modal.style.display = 'flex';
}

function closeChecklist() {
    document.getElementById('checklist-modal').style.display = 'none';
    document.getElementById('checklist-error').style.display = 'none';
    // Uncheck boxes for next time
    document.querySelectorAll('input[name="checklist"]').forEach(cb => cb.checked = false);
}

function confirmAndConnect() {
    const requiredItems = document.querySelectorAll('input[name="checklist"][required]');
    const allRequiredChecked = Array.from(requiredItems).every(cb => cb.checked);
    const errorDiv = document.getElementById('checklist-error');

    if (allRequiredChecked) {
        errorDiv.style.display = 'none';

        const dialOutNeeded = document.getElementById('dial-out-needed').checked;

        closeChecklist();
        requestImmediateCall(checklistLang, checklistType, dialOutNeeded);
    } else {
        errorDiv.style.display = 'block';
    }
}


// --- Language Grid Logic ---
function renderLanguages() {
    const grid = document.getElementById('language-grid');
    if (!grid || typeof ALL_LANGUAGES === 'undefined' || !Array.isArray(ALL_LANGUAGES)) return;

    grid.innerHTML = '';
    ALL_LANGUAGES.forEach(lang => {
        const safeLang = String(lang || '').replace(/'/g, "\\'");
        const card = document.createElement('div');
        card.className = 'language-card';
        card.innerHTML = `
            <div class="lang-name">${lang}</div>
            <div class="lang-actions">
                <button type="button" class="btn-lang-call btn-audio" onclick="showPreCallChecklist('${safeLang}', 'Audio')">
                    <i class="fas fa-phone"></i> Audio
                </button>
                <button type="button" class="btn-lang-call btn-video" onclick="showPreCallChecklist('${safeLang}', 'Video')">
                    <i class="fas fa-video"></i> Video
                </button>
            </div>
        `;
        grid.appendChild(card);
    });
}



function filterLanguages() {
    const input = document.getElementById('language-search');
    const filter = input.value.toUpperCase();
    const cards = document.getElementsByClassName('language-card');

    for (let i = 0; i < cards.length; i++) {
        const name = cards[i].getElementsByClassName('lang-name')[0];
        const txtValue = name.textContent || name.innerText;
        if (txtValue.toUpperCase().indexOf(filter) > -1) {
            cards[i].style.display = "";
        } else {
            cards[i].style.display = "none";
        }
    }
}

function populateScheduleLanguageDropdown() {
    const select = document.getElementById('sched-lang');
    if (!select || typeof ALL_LANGUAGES === 'undefined' || !Array.isArray(ALL_LANGUAGES)) return;

    select.innerHTML = '<option value="" disabled selected>Select a language.</option>';

    const sortedLangs = [...ALL_LANGUAGES].sort((a, b) =>
        String(a).localeCompare(String(b))
    );

    sortedLangs.forEach(lang => {
        const option = document.createElement('option');
        option.value = lang;
        option.text = lang;
        select.appendChild(option);
    });
}


function filterScheduleLanguages() {
    const input = document.getElementById('sched-lang-search');
    const select = document.getElementById('sched-lang');
    if (!input || !select || typeof ALL_LANGUAGES === 'undefined') return;

    const filter = input.value.toLowerCase();
    
    select.innerHTML = '<option value="" disabled selected>Select a language...</option>';
    
    const sortedLangs = [...ALL_LANGUAGES].sort();
    let matchCount = 0;
    let firstMatch = null;
    
    sortedLangs.forEach(lang => {
        if (lang.toLowerCase().includes(filter)) {
            const option = document.createElement('option');
            option.value = lang;
            option.text = lang;
            select.appendChild(option);
            matchCount++;
            if (!firstMatch) firstMatch = lang;
        }
    });

    if (matchCount === 1) {
        select.value = firstMatch;
    } else if (matchCount === 0) {
        const option = document.createElement('option');
        option.text = "No matches found";
        option.disabled = true;
        select.appendChild(option);
    }
}


function openEscalationModal() {
    const modal = document.getElementById('client-escalation-modal');
    if (modal) modal.style.display = 'flex';
}

function closeEscalationModal() {
    const modal = document.getElementById('client-escalation-modal');
    if (modal) modal.style.display = 'none';
}

async function submitManualEscalation() {
    if (!activeCallId) {
        alert('No active call to escalate.');
        return;
    }

    const btn = document.querySelector('#client-escalation-modal .modal-footer .btn-primary, #client-escalation-modal button[onclick="submitManualEscalation()"]');
    const originalText = btn ? btn.textContent : 'Send Escalation';

    const reason =
        document.getElementById('client-escalation-reason')?.value?.trim() ||
        'Need manager support';

    const severity =
        document.getElementById('client-escalation-severity')?.value?.trim().toLowerCase() ||
        'urgent';

    const details =
        document.getElementById('client-escalation-details')?.value?.trim() || '';

    try {
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Sending...';
        }

        const res = await fetch(`/api/escalate/${encodeURIComponent(activeCallId)}`, {
            method: 'POST',
            headers: authHeaders({
                'Content-Type': 'application/json'
            }),
            body: JSON.stringify({
                source: 'manual',
                reason,
                severity,
                details
            })
        });

        const rawText = await res.text();
        let result = {};

        try {
            result = rawText ? JSON.parse(rawText) : {};
        } catch {
            throw new Error(rawText || 'Invalid server response.');
        }

        if (!res.ok || result.success === false) {
            throw new Error(result.message || 'Failed to submit escalation.');
        }

        alert(`Escalation sent successfully. Ref: ${result.escalationId || 'Created'}`);

        const detailsInput = document.getElementById('client-escalation-details');
        if (detailsInput) detailsInput.value = '';

        closeEscalationModal();
    } catch (e) {
        console.error('Manual escalation error:', e);
        alert('Failed to submit escalation: ' + e.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = originalText;
        }
    }
}

// --- System Check Logic ---
async function runClientSpeedTest() {
    const resultDiv = document.getElementById('client-network-results');
    resultDiv.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Testing connection quality...';
    resultDiv.style.color = 'var(--text-muted)';

    const startTime = Date.now();
    try {
        // Fetch a small image from a reliable CDN to measure download speed
        const response = await fetch('https://upload.wikimedia.org/wikipedia/commons/3/3a/Cat03.jpg?t=' + startTime);
        const blob = await response.blob();
        const endTime = Date.now();
        
        const duration = (endTime - startTime) / 1000; // seconds
        const sizeBits = blob.size * 8;
        const bps = sizeBits / duration;
        const mbps = (bps / (1024 * 1024)).toFixed(2);
        
        resultDiv.innerHTML = `
            <span style="color: var(--success-color);"><i class="fas fa-check-circle"></i> ${mbps} Mbps</span>
        `;
    } catch (e) {
        resultDiv.innerHTML = '<span style="color: var(--danger-color);">Test Failed (Network Error)</span>';
    }
}

let clientAudioContext = null;
let clientAudioAnimationId = null;

async function startClientCameraTest() {
    const video = document.getElementById('test-video-preview');
    try {
        testStream = await tryGetUserMediaWithFallbacks(true);
video.srcObject = testStream;
video.muted = true;
video.autoplay = true;
video.playsInline = true;
video.play().catch(() => {});

        // --- Audio Meter Logic ---
        clientAudioContext = new (window.AudioContext || window.webkitAudioContext)();
        const analyser = clientAudioContext.createAnalyser();
        const microphone = clientAudioContext.createMediaStreamSource(testStream);
        microphone.connect(analyser);
        analyser.fftSize = 256;
        const bufferLength = analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);

        const updateMicLevel = () => {
            if (!testStream) return;
            analyser.getByteFrequencyData(dataArray);
            let sum = 0;
            for(let i = 0; i < bufferLength; i++) sum += dataArray[i];
            let avg = sum / bufferLength;
            const bar = document.getElementById('client-mic-level-bar');
            if(bar) bar.style.width = Math.min(100, avg * 2.5) + '%';
            clientAudioAnimationId = requestAnimationFrame(updateMicLevel);
        };
        updateMicLevel();
    } catch (err) {
        console.error("Camera test failed:", err);
        alert("Could not access camera. Please check permissions.");
    }
}

function stopClientCameraTest() {
    const video = document.getElementById('test-video-preview');
    if (testStream) {
        testStream.getTracks().forEach(t => t.stop());
        testStream = null;
    }
    if (video) video.srcObject = null;

    if (clientAudioAnimationId) {
        cancelAnimationFrame(clientAudioAnimationId);
        clientAudioAnimationId = null;
    }
    if (clientAudioContext) {
        clientAudioContext.close();
        clientAudioContext = null;
    }
    const bar = document.getElementById('client-mic-level-bar');
    if(bar) bar.style.width = '0%';
}

// --- Session Timeout Logic ---
function initSessionTimeout() {
    const timeoutDuration = 60 * 60 * 1000; // 60 minutes (1 hour)
    const warningDuration = 120 * 1000; // 1 minute warning
    let timeoutTimer;
    let countdownInterval;
    
    const modal = document.getElementById('session-timeout-modal');
    const countdownEl = document.getElementById('session-countdown');
    const stayBtn = document.getElementById('btn-stay-logged-in');

    if (stayBtn) {
        stayBtn.addEventListener('click', resetTimer);
    }

    function resetTimer() {
        clearTimeout(timeoutTimer);
        clearInterval(countdownInterval);
        
        if (modal) modal.style.display = 'none';

        // Set timer to trigger warning 1 minute before actual timeout
        timeoutTimer = setTimeout(showWarning, timeoutDuration - warningDuration);
    }

    function showWarning() {
        if (!modal || !countdownEl) return;
        
        modal.style.display = 'flex';
        let secondsLeft = 120;
        countdownEl.innerText = secondsLeft;

        countdownInterval = setInterval(() => {
            secondsLeft--;
            countdownEl.innerText = secondsLeft;
            if (secondsLeft <= 0) {
                clearInterval(countdownInterval);
                logoutUser();
            }
        }, 1000);
    }

    window.addEventListener('mousemove', resetTimer);
    window.addEventListener('keydown', resetTimer);
    window.addEventListener('click', resetTimer);
    window.addEventListener('scroll', resetTimer);
    
    resetTimer();
}

// Initialize
document.addEventListener('DOMContentLoaded', async () => {
    renderLanguages();
    populateScheduleLanguageDropdown();
    populateClientCountryCodes();
    populateTimezones();
    loadSettings();
    initSessionTimeout();

    let user = null;

    try {
        const response = await fetch('/api/auth/validate?expectedRole=client', {
            credentials: 'include',
            cache: 'no-store',
            headers: authHeaders()
        });

        const raw = await response.text().catch(() => '');
        try {
            user = raw ? JSON.parse(raw) : null;
        } catch {
            user = null;
        }

        if (!response.ok || !user) {
            throw new Error(`Session invalid: ${response.status} ${raw}`);
        }
    } catch (error) {
    console.error('Client auth validation failed:', error);
    sessionStorage.removeItem('userId');
    sessionStorage.removeItem('userRole');
    sessionStorage.removeItem('clientPublicId');
    sessionStorage.removeItem('clientCurrentView');
    window.location.replace('login.html');
    return;
}

    try {
        const validatedRole = String(user.role || '').trim().toLowerCase();
        const validatedId = String(user.id || '').trim();
        const validatedPublicId = String(user.clientId || user.publicId || '').trim();

       if (validatedRole !== 'client') {
    console.warn('Blocked cross-role session on client portal:', validatedRole);

    sessionStorage.removeItem('userId');
    sessionStorage.removeItem('userRole');
    sessionStorage.removeItem('clientPublicId');
    sessionStorage.removeItem('clientCurrentView');

    alert('Your session does not belong to the Client portal. Please log in again with the correct account.');
    window.location.replace('login.html');
    return;
}

        const storedUserId = String(sessionStorage.getItem('userId') || '').trim();
        const storedUserRole = String(sessionStorage.getItem('userRole') || '').trim().toLowerCase();

        if (storedUserRole && storedUserRole !== 'client') {
            console.warn('Clearing stale non-client session storage on client portal:', {
                storedUserRole
            });
            sessionStorage.clear();
        }

        if (storedUserRole && storedUserRole !== 'client') {
    console.warn('Clearing stale non-client session storage on client portal:', {
        storedUserRole
    });
    sessionStorage.removeItem('userId');
    sessionStorage.removeItem('userRole');
    sessionStorage.removeItem('clientPublicId');
    sessionStorage.removeItem('clientCurrentView');
}
        USER_ID = validatedId;
        CLIENT_PUBLIC_ID = validatedPublicId;

        sessionStorage.setItem('userId', validatedId);
        sessionStorage.setItem('userRole', 'client');
        sessionStorage.setItem('clientPublicId', validatedPublicId);

        const savedView = sessionStorage.getItem('clientCurrentView') || 'request-call';
        const navLink = document.querySelector(`.nav-item[onclick*="'${savedView}'"]`);

        updateClientViewHistory(savedView, true);
        switchView(savedView, navLink);

        try {
            await populateInterpretersDropdown();
        } catch (e) {
            console.error('Non-auth startup error in populateInterpretersDropdown:', e);
        }

               try {
            await loadClientProfile();

            try {
                await fetchClientAppointments();
            } catch (e) {
                console.error('Startup appointment load error:', e);
            }

            try {
                await fetchClientBilling();
            } catch (e) {
                console.error('Startup billing load error:', e);
            }

            try {
                fetchClientHistory();
            } catch (e) {
                console.error('Startup history load error:', e);
            }

        } catch (e) {
            console.error('Non-auth startup error in loadClientProfile:', e);
        }
    } catch (error) {
        console.error('Client portal startup error after auth succeeded:', error);
    }


    const confirmBookingBtn = document.getElementById('confirm-booking-btn');
if (confirmBookingBtn) {
    confirmBookingBtn.addEventListener('click', async (event) => {
        event.preventDefault();
        await submitAppointment();
    });
}

    window.addEventListener('beforeunload', () => {
        if (appointmentsPollingInterval) clearInterval(appointmentsPollingInterval);
        if (clientHistoryInterval) clearInterval(clientHistoryInterval);
        if (activeAppointmentJoinPoll) clearInterval(activeAppointmentJoinPoll);
        if (callListenerUnsubscribe) clearInterval(callListenerUnsubscribe);
    });
});

function listenForPendingAppointments() {
    if (!USER_ID) return;

    // Polling for pending appointments
    // setInterval...
}

async function populateInterpretersDropdown() {
    const select = document.getElementById('sched-interpreter');
    if (!select) return;

    select.innerHTML = '<option value="">Any Available</option>';

    try {
        const response = await fetch('/api/interpreters?status=online', {
            credentials: 'include',
            headers: authHeaders(),
            cache: 'no-store'
        });

        const interpreters = await response.json().catch(() => []);

        if (!response.ok || !Array.isArray(interpreters)) {
            throw new Error('Failed to load interpreters.');
        }

        interpreters.forEach(data => {
            const option = document.createElement('option');
            option.value = data.id;
            option.text = `${data.name} (ID: ${data.interpreterId || 'N/A'})`;
            select.appendChild(option);
        });
    } catch (e) {
        console.error('Error fetching interpreters:', e);
        select.innerHTML = '<option value="">Any Available</option>';
    }
}

function playConnectionSound() {
    if (sessionStorage.getItem('soundEnabled') === 'false') return;
    try {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        if (!AudioContext) return;
        
        const ctx = new AudioContext();
        
        // Success Chime (Ascending Major Triad)
        const now = ctx.currentTime;
        
        const playNote = (freq, time) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(ctx.destination);
            
            osc.frequency.value = freq;
            osc.type = 'sine';
            
            gain.gain.setValueAtTime(0.1, time);
            gain.gain.exponentialRampToValueAtTime(0.001, time + 0.5);
            
            osc.start(time);
            osc.stop(time + 0.5);
        };

        playNote(523.25, now);       // C5
        playNote(659.25, now + 0.1); // E5
        playNote(783.99, now + 0.2); // G5
        
    } catch (e) { console.error("Audio play error", e); }
}

function closeClientRatingModal() {
    document.getElementById('client-rating-modal').style.display = 'none';
    document.getElementById('client-rating-comments').value = '';
    const ratingGroup = document.getElementById('client-rating-stars');
    if(ratingGroup) {
        ratingGroup.dataset.rating = 0;
        ratingGroup.querySelectorAll('i').forEach(s => s.className = 'far fa-star');
    }
    lastEndedCallId = null;
}

function calculateEndTime() {
    const startTime = document.getElementById('sched-time').value;
    const duration = parseInt(document.getElementById('sched-duration').value) || 0;
    const endTimeInput = document.getElementById('sched-end-time');

    if (startTime && duration) {
        const [hours, minutes] = startTime.split(':').map(Number);
        const date = new Date();
        date.setHours(hours, minutes);
        date.setMinutes(date.getMinutes() + duration);
        
        const endHours = date.getHours().toString().padStart(2, '0');
        const endMinutes = date.getMinutes().toString().padStart(2, '0');
        endTimeInput.value = `${endHours}:${endMinutes}`;
    }
    updateScheduleSummary();
}

function populateTimezones() {
    const select = document.getElementById('sched-timezone');
    if (!select) return;
    
    const timezones = [
        "UTC", "US/Pacific", "US/Mountain", "US/Central", "US/Eastern", 
        "Canada/Atlantic", "Europe/London", "Europe/Paris", "Europe/Berlin",
        "Africa/Nairobi", "Africa/Cairo", "Africa/Johannesburg", "Asia/Dubai",
        "Asia/Kolkata", "Asia/Bangkok", "Asia/Singapore", "Asia/Tokyo",
        "Australia/Sydney", "Pacific/Auckland"
    ];
    
    // Try to guess user's timezone
    const userTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!timezones.includes(userTz)) timezones.push(userTz);
    timezones.sort();

    select.innerHTML = timezones.map(tz => 
        `<option value="${tz}" ${tz === userTz ? 'selected' : ''}>${tz}</option>`
    ).join('');
}

function calculateDuration() {
    const startTime = document.getElementById('sched-time').value;
    const endTime = document.getElementById('sched-end-time').value;
    const durationSelect = document.getElementById('sched-duration');

    if (startTime && endTime) {
        const [startH, startM] = startTime.split(':').map(Number);
        const [endH, endM] = endTime.split(':').map(Number);
        
        const startDate = new Date();
        startDate.setHours(startH, startM, 0);
        
        const endDate = new Date();
        endDate.setHours(endH, endM, 0);
        
        // Validation: Prevent End Time from being earlier than Start Time
        if (endDate < startDate) {
            alert("End Time cannot be earlier than Start Time.");
            calculateEndTime(); // Reset End Time based on current duration
            return;
        }
        
        const diffMs = endDate - startDate;
        const diffMins = Math.round(diffMs / 60000);
        
        if (diffMins > 0) {
            // Check if option exists, if not add it dynamically
            let option = Array.from(durationSelect.options).find(opt => parseInt(opt.value) === diffMins);
            if (!option) {
                option = document.createElement('option');
                option.value = diffMins;
                option.text = `${diffMins} Minutes`;
                durationSelect.add(option);
            }
            durationSelect.value = diffMins;
        }
    }
    updateScheduleSummary();
}

window.addEventListener('storage', function (event) {
    if (event.key === 'logout' && event.newValue === 'true') {
        sessionStorage.clear();
        window.location.replace('login.html');
    }
});
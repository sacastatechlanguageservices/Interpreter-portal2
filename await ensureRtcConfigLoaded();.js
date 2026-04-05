await ensureRtcConfigLoaded();
peerConnection = new RTCPeerConnection(rtcConfig);

        peerConnection.ontrack = (event) => {
            const stream = event.streams && event.streams[0] ? event.streams[0] : null;
            if (!stream) return;

            remoteStream = stream;

            const remoteEl =
                document.getElementById('active-call-remote-video') ||
                document.getElementById('remote-call-video') ||
                document.getElementById('active-remote-video');

            if (remoteEl) {
                remoteEl.srcObject = remoteStream;
                remoteEl.autoplay = true;
                remoteEl.playsInline = true;
                remoteEl.muted = false;
                remoteEl.style.display = wantsVideo ? 'block' : 'none';
                remoteEl.play().catch(err => {
                    console.warn('Interpreter remote media play warning:', err);
                });
            }
        };

        peerConnection.onconnectionstatechange = () => {
            const state = peerConnection?.connectionState;
            console.log('Interpreter peer connection state:', state);

            if (state === 'connected' && !callDurationInterval) {
                startCallDurationTimer();
            }

            if (state === 'failed' || state === 'disconnected' || state === 'closed') {
                console.warn('Interpreter connection state:', state);
            }
        };

        peerConnection.oniceconnectionstatechange = () => {
            console.log('Interpreter ICE state:', peerConnection?.iceConnectionState);
        };

        localStream.getTracks().forEach(track => {
            track.enabled = true;
            peerConnection.addTrack(track, localStream);
        });

        activeCallDocId = callIdForAccept;
        startInterpreterLocationUpdates(activeCallDocId);
        currentIncomingCallId = null;

        document.getElementById('script-modal').style.display = 'flex';
        toggleScriptPanel(false);
        startActiveCallStatusWatcher();
        monitorNetworkQuality();

        const incomingOffer = acceptedCall.offer
            ? (typeof acceptedCall.offer === 'string'
                ? JSON.parse(acceptedCall.offer)
                : acceptedCall.offer)
            : null;

        if (incomingOffer) {
            await peerConnection.setRemoteDescription(
                new RTCSessionDescription(incomingOffer)
            );

            const answer = await peerConnection.createAnswer();
            await peerConnection.setLocalDescription(answer);
            await waitForIceGatheringComplete(peerConnection, 900);

            const answerRes = await fetch(`/api/calls/${callIdForAccept}/answer`, {
    method: 'POST',
    credentials: 'include',
    headers: authHeaders({
        'Content-Type': 'application/json'
    }),
    body: JSON.stringify({ answer: peerConnection.localDescription })
});

            const answerData = await answerRes.json().catch(() => ({}));

            if (!answerRes.ok) {
                throw new Error(answerData.message || 'Failed to send answer.');
            }
        } else {
            const offer = await peerConnection.createOffer({
                offerToReceiveAudio: true,
                offerToReceiveVideo: wantsVideo
            });

            await peerConnection.setLocalDescription(offer);
            await waitForIceGatheringComplete(peerConnection, 900);

            const offerRes = await fetch(`/api/calls/${callIdForAccept}/offer`, {
    method: 'POST',
    credentials: 'include',
    headers: authHeaders({
        'Content-Type': 'application/json'
    }),
    body: JSON.stringify({ offer: peerConnection.localDescription })
});

            const offerData = await offerRes.json().catch(() => ({}));

            if (!offerRes.ok) {
                throw new Error(offerData.message || 'Failed to send offer.');
            }

            answerUnsubscribe = setInterval(async () => {
                if (!activeCallDocId || !peerConnection || answerPollInFlight) return;

                answerPollInFlight = true;
                try {
                    const res = await fetch(`/api/calls/${activeCallDocId}`, {
    credentials: 'include',
    cache: 'no-store',
    headers: authHeaders()
});

                    if (!res.ok) return;

                    const data = await res.json();

                    if (data.answer && !peerConnection.currentRemoteDescription) {
                        const parsedAnswer =
                            typeof data.answer === 'string' ? JSON.parse(data.answer) : data.answer;

                        await peerConnection.setRemoteDescription(
                            new RTCSessionDescription(parsedAnswer)
                        );

                        clearInterval(answerUnsubscribe);
                        answerUnsubscribe = null;
                    }
                } catch (err) {
                    console.error('Interpreter answer polling error:', err);
                } finally {
                    answerPollInFlight = false;
                }
            }, 250);
        }










        async function ensureInterpreterLocalStream(wantsVideo) {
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
    localStream = await getInterpreterMediaWithFallbacks(needsVideo);

    localStream.getAudioTracks().forEach(track => {
        track.enabled = true;
    });
    localStream.getVideoTracks().forEach(track => {
        track.enabled = true;
    });

    return localStream;
}

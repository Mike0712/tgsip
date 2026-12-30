import { UserAgent, UserAgentOptions, Registerer, RegistererState, Inviter, Invitation, URI, Session, SessionState } from 'sip.js';
import store, { RootState } from '@/app/store';
import { apiClient } from '@/lib/api';
import { setStatus, setInvite, setAnswer, setHangup, setSessionState } from '../model/slice';
import { outgoingCallController } from './outgoingCallController';

const MIC_DENIED_MESSAGE = 'Нет доступа к микрофону. Разрешите Telegram использовать микрофон в настройках устройства и откройте приложение заново.';

/**
 * Telegram's in-app WebView silently drops window.alert(), so the user saw
 * "nothing happens" — use the Mini App popup, falling back to alert() in a
 * regular browser.
 *
 * showAlert() throws while another popup is open (the dialer's own
 * "Звонок на номер …" one is usually still up when the mic is denied), so
 * retry until it closes instead of losing the message.
 */
const ALERT_RETRY_MS = 500;
const ALERT_MAX_ATTEMPTS = 60; // ~30 s for the user to dismiss the previous popup

const showUserAlert = (message: string, attempt = 0) => {
  const webApp = typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;
  if (!webApp?.showAlert) {
    alert(message);
    return;
  }
  try {
    webApp.showAlert(message);
  } catch (error) {
    if (attempt < ALERT_MAX_ATTEMPTS) {
      setTimeout(() => showUserAlert(message, attempt + 1), ALERT_RETRY_MS);
    } else {
      console.warn('⚠️ showAlert failed:', error);
    }
  }
};

class SipService {
  private userAgent: UserAgent | null = null;
  private registerer: Registerer | null = null;
  private session: Inviter | Invitation | object = {};

  constructor(private host: string | null, private port: number | null, private username: string, private password: string, private turnServer: string | null) { }

  initialize() {
    const userAgentOptions: UserAgentOptions = {
      uri: UserAgent.makeURI(`sip:${this.username}@${this.host}`),
      transportOptions: {
        server: `wss://${this.host}:${this.port}/ws`,
      },
      authorizationUsername: this.username,
      authorizationPassword: this.password,
      delegate: {
        onInvite: (invitation) => {
          // Уже есть активный/звонящий вызов — отвечаем 486 Busy Here и не трогаем текущую сессию
          if (this.session instanceof Session && this.session.state !== SessionState.Terminated) {
            console.warn('📵 Incoming call rejected: line is busy');
            invitation.reject({ statusCode: 486, reasonPhrase: 'Busy Here' }).catch(console.error);
            return;
          }
          this.session = invitation;
          invitation.stateChange.addListener((state: SessionState) => {
            // Игнорируем события устаревших сессий
            if (this.session !== invitation) return;
            store.dispatch(setSessionState(state));
            this.listenSessionState(state);
            // Звонок принят, отменён звонящим или завершён — рингтон больше не нужен
            if (state === SessionState.Established || state === SessionState.Terminated) {
              store.dispatch(setInvite(false));
            }
          });
          store.dispatch(setInvite(true));
        },
        onConnect: () => {
          console.log('✅ WebSocket connected');
        },
        onDisconnect: (error?: Error) => {
          console.error('❌ WebSocket disconnected:', error);
          store.dispatch(setStatus('offline'));
        }
      }
    };
    if (this.turnServer) {
      const [turnIp, turnUsername, turnPassword] = this.turnServer.split(':');

      userAgentOptions.sessionDescriptionHandlerFactoryOptions = {
        peerConnectionConfiguration: {
          iceServers: [
            {
              urls: [
                `turn:${turnIp}:3478?transport=udp`,
                `turn:${turnIp}:3478?transport=tcp`
              ],
              username: turnUsername,
              credential: turnPassword
            }
          ],
          iceTransportPolicy: "relay"
        }
      };
    };

    this.userAgent = new UserAgent(userAgentOptions);
    this.registerer = new Registerer(this.userAgent);

    this.userAgent.start()
      .then(() => {
        console.log('✅ UserAgent started, registering...');
        this.registerer!.register();
        return this.registerer;
      })
      .then((registerer) => {
        registerer?.stateChange.addListener((state) => {
          console.log('📞 Registerer state:', state);
          switch (state) {
            case RegistererState.Initial:
              break;
            case RegistererState.Registered:
              store.dispatch(setStatus('online'));
              break;
            case RegistererState.Unregistered:
              store.dispatch(setStatus('offline'));
              break;
            case RegistererState.Terminated:
              break;
          }
        })
      })
      .catch((error) => {
        console.error('❌ SIP initialization error:', error);
        store.dispatch(setStatus('offline'));
      });
  }

  async makeCall(phone: string, listener: (state: string) => void, callerId?: string | null, args?: string[]) {
    const extraHeaders = args || [];
    if (process.env.NODE_ENV === 'development') {
      extraHeaders.push('X-app: test');
    }
    // Добавляем Caller ID в SIP headers если передан
    if (callerId) {
      extraHeaders.push(`P-Asserted-Identity: <sip:${callerId}@${this.host}>`);
      extraHeaders.push(`Remote-Party-ID: <sip:${callerId}@${this.host}>;party=calling;privacy=off`);
      console.log('📞 Using Caller ID:', callerId);
    }

    const target = UserAgent.makeURI(`sip:${phone}@${this.host}`);
    try {
      // Запрашиваем микрофон ДО звонка (критично для мобильных)
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        console.log('🎤 Microphone access granted');
        // Останавливаем стрим, SIP.js создаст свой
        stream.getTracks().forEach(track => track.stop());
      } catch (micError) {
        console.error('❌ Microphone access denied:', micError);
        showUserAlert(MIC_DENIED_MESSAGE);
        return;
      }

      if (this.userAgent instanceof UserAgent && target instanceof URI) {
        // Conference dial-ins (bridge-manager.tsx) also go through here,
        // tagged with X-bridgeId — those are tracked in call_sessions, not
        // in the personal call history, and get no PSTN status/tones.
        const isBridgeDial = extraHeaders.some((h) => h.startsWith('X-bridgeId:'));
        // PSTN dialer call: X-Call-Token lets asterserver's ARI tracker report
        // this call's progress/hangup cause back to us over SSE.
        const callToken = isBridgeDial ? null : outgoingCallController.start(phone);
        if (callToken) extraHeaders.push(`X-Call-Token: ${callToken}`);

        const inviter = new Inviter(this.userAgent, target, {
          sessionDescriptionHandlerOptions: {
            constraints: { audio: true, video: false }
          },
          // Play the provider's 183 audio (ringback / "number unavailable"
          // announcements) instead of silence until 200 OK.
          earlyMedia: Boolean(callToken),
          extraHeaders
        });
        this.session = inviter;
        {
          const callReport = isBridgeDial ? null : this.reportOutgoingCallStarted(phone, callerId);

          if (callToken) {
            inviter.delegate = {
              onBye: (bye) => {
                bye.accept().catch(() => undefined);
                outgoingCallController.onRemoteBye(callToken, bye.request.getHeader('Reason'));
              },
            };
          }

          inviter.stateChange.addListener((state: string) => {
            this.listenSessionState(state);
            if (callReport) {
              if (state === SessionState.Established) this.reportOutgoingCallEvent(callReport, 'answered');
              if (state === SessionState.Terminated) this.reportOutgoingCallEvent(callReport, 'ended');
            }
            if (callToken && state === SessionState.Terminated) outgoingCallController.onTerminated(callToken);
            listener(state);
          });

          inviter.invite(callToken ? {
            requestDelegate: {
              onProgress: (response) => {
                const hasSdp = Boolean(response.message.body);
                outgoingCallController.onProgress(callToken, response.message.statusCode ?? 0, hasSdp);
                if (hasSdp && this.session === inviter) this.setupRemoteMedia();
              },
              onAccept: () => outgoingCallController.onAccept(callToken),
              onReject: (response) => outgoingCallController.onReject(
                callToken,
                response.message.statusCode ?? 0,
                response.message.reasonPhrase ?? '',
                response.message.getHeader('Reason'),
              ),
            },
          } : undefined).catch((error) => {
            console.error('❌ INVITE failed:', error);
          });
          if (this.turnServer) {
             const pc = (inviter.sessionDescriptionHandler as unknown as { peerConnection: RTCPeerConnection }).peerConnection;
             let relayFound = false;
              // 1) Слушаем появление кандидатов
              pc.onicecandidate = (e) => {
                if (e.candidate && e.candidate.candidate.includes("typ relay")) {
                  relayFound = true;
                  console.log("TURN relay candidate detected");
                }
              };

              // 2) Слушаем завершение ICE-gathering
              pc.onicegatheringstatechange = () => {
                if (pc.iceGatheringState === "complete") {
                  console.log("ICE gathering completed");

                  if (!relayFound) {
                    console.error("TURN relay not found — aborting call");
                    (this.session as Session).bye();
                  }
                }
              };

              // 3) Дополнительно можно слушать ICE connection events
              pc.oniceconnectionstatechange = () => {
                console.log("ICE state:", pc.iceConnectionState);

                if (pc.iceConnectionState === "failed") {
                  console.error("ICE failed — likely TURN issue");
                  (this.session as Session).bye();
                }
              };
          }
        }
      }
    } catch ($e) {
      console.log($e, 'err');
    }
  }

  async makeCallToSipAccount(sipUsername: string, listener: (state: string) => void) {
    const target = UserAgent.makeURI(`sip:${ sipUsername } @${ this.host } `);
    
    try {
      // Запрашиваем микрофон ДО звонка (критично для мобильных)
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        console.log('🎤 Microphone access granted');
        // Останавливаем стрим, SIP.js создаст свой
        stream.getTracks().forEach(track => track.stop());
      } catch (micError) {
        console.error('❌ Microphone access denied:', micError);
        showUserAlert(MIC_DENIED_MESSAGE);
        return;
      }

      if (this.userAgent instanceof UserAgent && target instanceof URI) {
        this.session = new Inviter(this.userAgent, target, {
          sessionDescriptionHandlerOptions: {
            constraints: { audio: true, video: false }
          }
        });
        if (this.session instanceof Session) {
          this.session.stateChange.addListener((state: string) => {
            this.listenSessionState(state);
            listener(state);
          });
          console.log(`📞 Calling SIP account: ${ sipUsername } `);
          this.session.invite();
        }
      }
    } catch ($e) {
      console.error('❌ Error making call to SIP account:', $e);
    }
  }
  answer() {
    if (this.session instanceof Invitation) {
      this.session.accept();
      store.dispatch(setAnswer(false));
    }
  }
  hangup() {
    // Always reset the flag — it's an edge trigger (StatusPanel effect on
    // `hangup`); left at true, the next "hang up" tap would never fire.
    store.dispatch(setHangup(false));
    outgoingCallController.onLocalHangup();
    const session = this.session;
    if (!(session instanceof Session)) return;
    if (session instanceof Inviter && (session.state === SessionState.Initial || session.state === SessionState.Establishing)) {
      // Not answered yet — bye() is invalid here, the INVITE must be CANCELled.
      session.cancel().catch((error) => console.error('❌ Failed to cancel call:', error));
    } else if (session instanceof Invitation && session.state === SessionState.Initial) {
      session.reject().catch((error) => console.error('❌ Failed to reject call:', error));
    } else if (session.state === SessionState.Established) {
      session.bye().catch((error) => console.error('❌ Failed to hang up:', error));
    }
  }
  getSession() {
    return this.session;
  }

  sendDTMF(tone: string) {
    if (this.session instanceof Session) {
      const dtmfOptions = {
        duration: 100,
        interToneGap: 70
      };

      this.session.sessionDescriptionHandler?.sendDtmf(tone, dtmfOptions);
      console.log('📞 DTMF sent:', tone);
    } else {
      console.warn('⚠️ No active session to send DTMF');
    }
  }

  toggleMute() {
    if (!(this.session instanceof Session)) {
      console.warn('⚠️ No active session for toggleMute');
      return false;
    }

    const peerConnection = (this.session.sessionDescriptionHandler as any)?.peerConnection;
    if (!peerConnection) {
      console.warn('⚠️ No peer connection for toggleMute');
      return false;
    }

    // Получаем все local audio tracks через senders
    const senders = peerConnection.getSenders();
    console.log(`[toggleMute] Found ${senders.length} senders`);
    
    let currentMutedState: boolean | null = null;
    let hasAudioTracks = false;
    let newMutedState = false;

    for (const sender of senders) {
      if (sender.track && sender.track.kind === 'audio') {
        hasAudioTracks = true;
        // Определяем текущее состояние по первому треку (muted = !enabled)
        if (currentMutedState === null) {
          currentMutedState = !sender.track.enabled;
          newMutedState = !currentMutedState; // Переключаем состояние
          console.log(`[toggleMute] Current muted state: ${currentMutedState}, switching to: ${newMutedState}`);
        }
        // Переключаем: устанавливаем enabled в противоположное значение
        const oldEnabled = sender.track.enabled;
        sender.track.enabled = newMutedState ? false : true; // enabled = !muted
        console.log(`🔇 Local audio track ${oldEnabled ? 'enabled' : 'disabled'} -> ${sender.track.enabled ? 'enabled' : 'disabled'}`);
      }
    }

    if (!hasAudioTracks) {
      console.warn('⚠️ No local audio tracks found for toggleMute');
      return false;
    }

    // Возвращаем новое состояние (muted = !enabled)
    return newMutedState;
  }

  private setupRemoteMedia() {
    const mediaElement = document.getElementById('mediaElement') as HTMLMediaElement | null;
    const remoteStream = new MediaStream();
    if (mediaElement) {
      mediaElement.addEventListener('error', console.error);
      mediaElement.addEventListener('suspend', console.log);
      mediaElement.addEventListener('abort', console.log);
      mediaElement.addEventListener('volumechange', console.log);
      mediaElement.addEventListener('ended', console.log);
      if (this.session instanceof Session) {
        const peerConnection = (this.session.sessionDescriptionHandler as any)?.peerConnection;
        if (peerConnection) {
          for (const receiver of peerConnection.getReceivers()) {
            if (receiver.track) {
              remoteStream.addTrack(receiver.track);
              console.log('🎵 Added remote track:', receiver.track.kind);
            }
          }
        }
      }
      mediaElement.srcObject = remoteStream;
      mediaElement.volume = 1.0;
      
      // Критично для iOS/Safari
      mediaElement.setAttribute('playsinline', 'true');
      mediaElement.setAttribute('autoplay', 'true');
      
      console.log('🔊 Starting remote media playback...');
      return mediaElement.play()
        .then(() => console.log('✅ Remote audio playing'))
        .catch(err => {
          console.error('❌ Audio playback failed:', err);
          // Уведомляем UI что нужен user interaction
          window.dispatchEvent(new Event('audio-play-failed'));
          // Попытка воспроизведения после user interaction
          document.addEventListener('click', () => {
            mediaElement.play().catch(console.error);
          }, { once: true });
        });
    }
  }

  // Best-effort — a failed report must never block the actual call.
  private reportOutgoingCallStarted(phone: string, callerId?: string | null): Promise<number | null> {
    return apiClient
      .reportOutgoingCallStarted(phone, callerId)
      .then((res) => {
        const id = res.data?.call?.id;
        if (!res.success || typeof id !== 'number') {
          console.warn('⚠️ Failed to report outgoing call start:', res.error);
          return null;
        }
        return id;
      })
      .catch((error) => {
        console.warn('⚠️ Failed to report outgoing call start:', error);
        return null;
      });
  }

  private reportOutgoingCallEvent(callReport: Promise<number | null>, event: 'answered' | 'ended') {
    callReport
      .then((id) => (id === null ? undefined : apiClient.reportOutgoingCallEvent(id, event)))
      .then((res) => {
        if (res && !res.success) console.warn(`⚠️ Failed to report outgoing call ${event}:`, res.error);
      })
      .catch((error) => console.warn(`⚠️ Failed to report outgoing call ${event}:`, error));
  }

  private listenSessionState(state: string) {
    switch (state) {
      case SessionState.Established:
        this.setupRemoteMedia();
        break;
      case SessionState.Terminated:
        break;
    }
  }
}

export default SipService;

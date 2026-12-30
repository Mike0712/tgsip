/**
 * Microphone permission, requested straight from a user tap.
 *
 * Telegram (Desktop especially) only shows its own "allow microphone?" prompt
 * when getUserMedia() is called while the Mini App is in front and no Telegram
 * popup (showAlert etc.) is open — otherwise it answers NotAllowedError right
 * away, without asking. So the dialer asks here, first thing in the "call"
 * tap, and offers a "allow microphone" button to ask again.
 */

export type MicrophoneResult = 'granted' | 'denied' | 'no_device' | 'unsupported' | 'error';

export const requestMicrophone = async (): Promise<MicrophoneResult> => {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return 'unsupported';
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    // sip.js opens its own stream for the call — release this one.
    stream.getTracks().forEach((track) => track.stop());
    return 'granted';
  } catch (error) {
    const name = (error as { name?: string })?.name;
    console.error('❌ Microphone request failed:', error);
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
    if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'no_device';
    return 'error';
  }
};

export const MICROPHONE_PROBLEM_TEXT: Record<Exclude<MicrophoneResult, 'granted'>, string> = {
  denied:
    'Нет доступа к микрофону. Нажмите «Разрешить микрофон» и подтвердите запрос Telegram. ' +
    'Если запрос не появляется — разрешите Telegram доступ к микрофону в настройках устройства ' +
    '(Windows: Параметры → Конфиденциальность → Микрофон; телефон: настройки приложения Telegram) ' +
    'и перезапустите Telegram.',
  no_device: 'Микрофон не найден. Подключите микрофон и попробуйте снова.',
  unsupported: 'Это приложение Telegram не поддерживает доступ к микрофону. Попробуйте с телефона.',
  error: 'Не удалось включить микрофон. Попробуйте ещё раз.',
};

// Every phone refusal code, from resolvePhone() (in the browser) or from
// phone-otp set-international (server), as a sentence in the page language.
// The English text the server sends is never shown: codes only.

type T = (key: string, vars?: Record<string, string | number>) => string;

export function phoneErrorText(code: string, t: T): string {
  switch (code) {
    case 'EMPTY':
    case 'INVALID_GEORGIAN':
    case 'GEORGIAN_NUMBER':
      return t('account.phoneVerifyModal.validPhoneError');
    case 'NOT_INTERNATIONAL':
    case 'INVALID_NUMBER':
      return t('account.intlPhone.invalidNumber');
    case 'PHONE_IN_USE':
      return t('account.phoneVerifyModal.phoneTakenError');
    case 'EMAIL_NOT_CONFIRMED':
      return t('account.intlPhone.emailNotConfirmedError');
    case 'SMS_VERIFIED_ACCOUNT':
      return t('account.intlPhone.smsVerifiedAccountError');
    default:
      return t('account.intlPhone.saveFailedError');
  }
}

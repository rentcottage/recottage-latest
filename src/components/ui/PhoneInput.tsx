import { useEffect, useMemo, useState } from 'react';
import { useT } from '../../i18n';
import { countryOptions, callingCodeOf, entryFromStored, flagOf, isKnownCountry, loadExampleNumber, type PhoneEntry } from '../../lib/intlPhone';

interface Props {
  value: PhoneEntry;
  onChange: (next: PhoneEntry) => void;
  /** Classes for both boxes (border, radius, padding, focus) — so the field matches its form. */
  fieldClassName: string;
  placeholder?: string;
  autoFocus?: boolean;
  required?: boolean;
  disabled?: boolean;
  id?: string;
  /** Spoken name of the number field (the visible label is not tied to it). Default: "Phone number". */
  ariaLabel?: string;
}

/**
 * Phone field with a country picker (phase 3). Georgia is the default and
 * stays first; every other country libphonenumber-js knows follows, named in
 * the page language. The closed picker shows just the flag and calling code;
 * the real <select> lies invisibly on top, so it opens the native list (type
 * to jump) and screen readers get a labelled control.
 *
 * Typing a full '+44…' number works under any country: on blur it moves the
 * picker to that number's country. resolvePhone() decides what the entry is.
 */
export default function PhoneInput({ value, onChange, fieldClassName, placeholder, autoFocus, required, disabled, id, ariaLabel }: Props) {
  const { t, lang } = useT();
  const options = useMemo(() => countryOptions(lang), [lang]);
  const country = isKnownCountry(value.country) ? value.country : 'GE';
  // The placeholder follows the picked country: a sample number written the
  // way that country writes it (loaded lazily; Georgia needs nothing).
  const [example, setExample] = useState<{ iso: string; text: string }>({ iso: 'GE', text: '555 12 34 56' });
  useEffect(() => {
    if (country === 'GE') { setExample({ iso: 'GE', text: '555 12 34 56' }); return; }
    let live = true;
    loadExampleNumber().then((ex) => { if (live) setExample({ iso: country, text: ex(country) }); }).catch(() => {});
    return () => { live = false; };
  }, [country]);

  const onBlur = () => {
    const typed = value.national.trim();
    if (!/^(\+|00)/.test(typed)) return;
    const next = entryFromStored(typed);
    if (next.national && (next.country !== 'GE' || /^(\+|00)\s*\(?995/.test(typed))) onChange(next);
  };

  return (
    <div className="flex gap-2">
      <div className={`relative flex-shrink-0 flex items-center gap-1 ${fieldClassName.replace(/\bw-full\b/g, "")}`}>
        <span aria-hidden="true" className="text-base leading-none">{flagOf(country)}</span>
        <span aria-hidden="true" className="text-sm font-semibold text-gray-700 tabular-nums">+{callingCodeOf(country)}</span>
        <i aria-hidden="true" className="ri-arrow-down-s-line text-gray-400 text-sm"></i>
        <select
          aria-label={t('account.intlPhone.countryLabel')}
          value={country}
          disabled={disabled}
          onChange={(e) => onChange({ country: e.target.value, national: value.national })}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
        >
          {options.map((o) => (
            <option key={o.iso} value={o.iso}>{o.label}</option>
          ))}
        </select>
      </div>
      <input
        id={id}
        type="tel"
        autoComplete="tel-national"
        value={value.national}
        onChange={(e) => onChange({ country, national: e.target.value })}
        onBlur={onBlur}
        placeholder={placeholder ?? (example.iso === country ? example.text : '')}
        aria-label={ariaLabel ?? t('account.phoneVerifyModal.phoneNumber')}
        autoFocus={autoFocus}
        required={required}
        disabled={disabled}
        className={`min-w-0 flex-1 ${fieldClassName}`}
      />
    </div>
  );
}

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import Header from '../../components/feature/Header';
import Footer from '../../components/feature/Footer';
import PropertyReviews from './components/PropertyReviews';
import PropertyGallery from './components/PropertyGallery';
import PropertyActivities from './components/PropertyActivities';
import BookingWidget from './components/BookingWidget';
import PhoneVerifyModal from '../../components/feature/PhoneVerifyModal';
import AuthModals from '../../components/feature/AuthModals';
import ContactModal from '../../components/feature/ContactModal';
import { rememberAuthReturn, forgetAuthReturn } from '../../lib/authReturn';
import SEO from '../../components/feature/SEO';
import { supabase } from '../../lib/supabase';
import { FEATURE_FLAGS } from '../../lib/featureFlags';
import { fetchActivePromos, findPromoForLocation, applyPromoDiscount, type Promo } from '../../lib/promos';
import { fetchOffersForProperty, findOfferForStay, applyOfferToTotal, freeNightsFor, type HostOffer } from '../../lib/hostOffers';
import { useT } from '../../i18n';
import { listingText, translationColumns, type TranslatableListing } from '../../lib/listingText';
import { amenityLabel } from '../../lib/amenityLabels';
import { localizePlace } from '../../lib/locationNormalizer';
import { localizeHostName } from '../../lib/hostNames';
import { isStayUnavailable, parseUnavailableRanges, type UnavailableRange } from '../../lib/availability';
import { buildListingSchema } from '../../lib/listingSchema';
import { eligibilityFor, type BookingEligibility } from '../../lib/bookingEligibility';
import { bookingLimitMessage } from '../../lib/bookingLimits';
import { normalizeGeoPhone } from '../../lib/otp';
import { ensurePhoneVerification } from '../../hooks/useAuth';

const BOOKING_FN_URL = 'https://fkjkyzpunatzkovqxyzp.supabase.co/functions/v1/bog-payment?action=create-order';

interface BlockedRange {
  id: string;
  property_id: string;
  start_date: string;
  end_date: string;
}

interface ICalBlockedRange {
  id: string;
  property_id: string;
  start_date: string;
  end_date: string;
  platform: string | null;
  summary: string | null;
}

// The public availability RPC carries no platform names, so there are no
// per-platform ranges to pass to the widget.
const NO_ICAL_RANGES: ICalBlockedRange[] = [];

export default function PropertyDetail() {
  const { t, plural, lang } = useT();
  const { id } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [property, setProperty] = useState<any>(null);
  const [isDbProperty, setIsDbProperty] = useState(false);
  const [pricingType, setPricingType] = useState<'fixed' | 'per_guest'>('fixed');
  const [guestPricingTiers, setGuestPricingTiers] = useState<Array<{ min_guests: number; max_guests: number; price_per_night: number }>>([]);
  const [unavailableRanges, setUnavailableRanges] = useState<UnavailableRange[]>([]);
  const [checkIn, setCheckIn] = useState('');
  const [checkOut, setCheckOut] = useState('');
  const [guests, setGuests] = useState('1');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitStatus, setSubmitStatus] = useState<'idle' | 'success' | 'error' | 'unauthenticated'>('idle');
  const [bookingError, setBookingError] = useState<string>('');
  const [bookingErrorCode, setBookingErrorCode] = useState<'phone_unverified' | null>(null);
  // Can this visitor book? Known before they pick dates or solve the captcha.
  const [eligibility, setEligibility] = useState<BookingEligibility>({ status: 'checking' });
  // Phase 3: a guest whose number is confirmed by email pays by card only.
  const cardOnly = eligibility.status === 'eligible' && eligibility.identity === 'email';
  const [eligibilityUserId, setEligibilityUserId] = useState('');
  const [verifyOpen, setVerifyOpen] = useState(false);
  const [phoneJustVerified, setPhoneJustVerified] = useState(false);
  const [authView, setAuthView] = useState<'login' | 'signup' | null>(null);
  const [contactPrefill, setContactPrefill] = useState<{ subject: string; message: string } | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<'pay_now' | 'pay_at_property'>('pay_at_property');
  useEffect(() => {
    if (cardOnly) setPaymentMethod('pay_now');
  }, [cardOnly, paymentMethod]);
  const [showFullDesc, setShowFullDesc] = useState(false);
  const [showAllAmenities, setShowAllAmenities] = useState(false);
  const [saved, setSaved] = useState(false); // decorative only — no favorites backend
  const [shareCopied, setShareCopied] = useState(false);
  const [bookingCaptchaToken, setBookingCaptchaToken] = useState('');
  const [corporateId, setCorporateId] = useState<string | null>(null);
  const [corporateClientName, setCorporateClientName] = useState('');
  const [activePromo, setActivePromo] = useState<Promo | null>(null);
  const [hostOffers, setHostOffers] = useState<HostOffer[]>([]);

  // Location-targeted promo — dormant until FEATURE_FLAGS.ENABLE_PROMOS is on.
  // The server (bog-payment) independently verifies and applies the same promo,
  // so this only controls what the guest sees.
  useEffect(() => {
    if (!FEATURE_FLAGS.ENABLE_PROMOS || !property?.location) { setActivePromo(null); return; }
    let cancelled = false;
    fetchActivePromos().then((promos) => {
      if (!cancelled) setActivePromo(findPromoForLocation(promos, property.location));
    });
    return () => { cancelled = true; };
  }, [property?.location]);

  // The host's own free-night offers on THIS property. Like promos, the server
  // (bog-payment) independently re-selects and re-applies the offer, so this
  // only controls what the guest sees — it can never change what is charged.
  useEffect(() => {
    if (!FEATURE_FLAGS.ENABLE_HOST_OFFERS || !property?.id) { setHostOffers([]); return; }
    let cancelled = false;
    fetchOffersForProperty(String(property.id)).then((o) => { if (!cancelled) setHostOffers(o); });
    return () => { cancelled = true; };
  }, [property?.id]);

  // Detect whether the signed-in user is an approved travel agency.
  // NOTE: never call supabase.auth.* inside onAuthStateChange — that callback
  // holds the auth lock, and an awaited auth call inside it deadlocks
  // getSession() for the whole page. Use the session it hands us and defer the
  // follow-up query so the lock is released first. (Same rule as useIsAgency.)
  useEffect(() => {
    let cancelled = false;
    async function detectFor(userId: string | null) {
      if (!userId) { if (!cancelled) setCorporateId(null); return; }
      const { data } = await supabase
        .from('corporate_applications')
        .select('id')
        .eq('user_id', userId)
        .eq('status', 'approved')
        .maybeSingle();
      if (!cancelled) setCorporateId(data?.id ?? null);
    }
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!cancelled) detectFor(session?.user?.id ?? null);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      const userId = session?.user?.id ?? null;
      setTimeout(() => { if (!cancelled) detectFor(userId); }, 0);
    });
    return () => { cancelled = true; sub.subscription.unsubscribe(); };
  }, []);

  // Booking eligibility — the same rule bog-payment applies at the end
  // (bookingIdentity: SMS-verified, or an email-method international number,
  // which may pay by card only), checked as soon as the page knows who is here
  // and again whenever they sign in or out. A failed read falls back to
  // "eligible": the server still decides, and its refusal is handled below.
  // Same auth-lock rule as above: defer the query out of the callback.
  const eligibilitySeq = useRef(0);
  const refreshEligibility = useCallback(async (userId: string | null) => {
    const seq = ++eligibilitySeq.current;
    if (!userId) {
      setEligibilityUserId('');
      setEligibility(eligibilityFor(false, null, normalizeGeoPhone));
      return;
    }
    setEligibilityUserId(userId);
    // Redeems a signup verification not yet applied to the profile (cheap no-op otherwise).
    await ensurePhoneVerification(userId).catch(() => false);
    const { data, error } = await supabase
      .from('profiles')
      .select('phone, phone_verified, verification_method')
      .eq('id', userId)
      .maybeSingle();
    if (seq !== eligibilitySeq.current) return; // a newer check started
    setEligibility(error ? { status: 'eligible' } : eligibilityFor(true, data, normalizeGeoPhone));
  }, []);

  useEffect(() => {
    let cancelled = false;
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!cancelled) void refreshEligibility(session?.user?.id ?? null);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'TOKEN_REFRESHED') return;
      const userId = session?.user?.id ?? null;
      setTimeout(() => {
        if (cancelled) return;
        if (userId) {
          setAuthView(null);
          // Signed in without leaving the page (email login): the dates are
          // still here, so the OAuth return target is not needed.
          forgetAuthReturn();
        }
        void refreshEligibility(userId);
      }, 0);
    });
    // Verified in some other modal on this page (ProfileCompletionGate's).
    const onVerified = () => {
      supabase.auth.getSession().then(({ data: { session } }) => {
        if (cancelled || !session?.user) return;
        setPhoneJustVerified(true);
        void refreshEligibility(session.user.id);
      });
    };
    window.addEventListener('rc:phone-verified', onVerified);
    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
      window.removeEventListener('rc:phone-verified', onVerified);
    };
  }, [refreshEligibility]);

  // Log in from the widget. Email login stays on this page; Google/Facebook
  // leave it, so remember the listing, dates and guests for /auth/callback.
  const openLoginFromWidget = () => {
    if (property?.id) rememberAuthReturn({ propertyId: String(property.id), checkIn, checkOut, guests });
    setAuthView('login');
  };
  const closeAuth = () => {
    forgetAuthReturn();
    setAuthView(null);
  };

  // "Contact us" for a number the SMS gateway cannot reach: the contact form,
  // pre-filled with this listing and the chosen dates.
  const openContactFromWidget = () => {
    if (!property) return;
    const vars = {
      title: String(property.title ?? ''),
      url: `${window.location.origin}/property/${property.id}`,
      checkIn,
      checkOut,
      guests,
    };
    setContactPrefill({
      subject: t('property.booking.contactSubject', vars),
      message: checkIn && checkOut
        ? t('property.booking.contactMessage', vars)
        : t('property.booking.contactMessageNoDates', vars),
    });
  };

  const handlePhoneVerified = useCallback(() => {
    setVerifyOpen(false);
    setPhoneJustVerified(true);
    setSubmitStatus('idle');
    setBookingError('');
    setBookingErrorCode(null);
    void refreshEligibility(eligibilityUserId || null);
  }, [eligibilityUserId, refreshEligibility]);

  useEffect(() => {
    async function loadProperty() {
      // SECURITY: public_properties only exposes display-safe columns of
      // approved listings (no host contact data). Keep the explicit list.
      const BASE_COLUMNS =
        'id, title, location, price_per_night, cover_photo_url, cover_photo_position, amenities, categories, description, bedrooms, bathrooms, max_guests, google_maps_url, latitude, longitude, address, accepted_payment_methods, pricing_type, guest_pricing_tiers, host_first_name, host_last_initial, photo_urls';
      // Added by a later DB migration than this code may be deployed with;
      // requesting a missing column fails the whole query, so fall back.
      // Empty while the view doesn't have them yet — see LISTING_TRANSLATIONS_LIVE.
      const TRANSLATION_COLUMNS = translationColumns('title_en', 'title_ru', 'description_en', 'description_ru', 'source_lang');

      const runQuery = (columns: string) =>
        supabase
          .from('public_properties')
          .select(columns)
          .eq('id', id)
          .maybeSingle()
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .returns<Record<string, any>>();

      let { data: app, error } = await runQuery(`${BASE_COLUMNS}${TRANSLATION_COLUMNS}`);
      if (error?.code === '42703' && TRANSLATION_COLUMNS) {
        ({ data: app, error } = await runQuery(BASE_COLUMNS));
      }

      if (error || !app) {
        navigate('/');
        return;
      }

      const hostName = `${app.host_first_name ?? ''} ${(app.host_last_initial ?? '').charAt(0)}.`.trim();
      const photos: string[] =
        app.photo_urls?.length > 0
          ? app.photo_urls
          : ['/cottage-placeholder.svg']; // self-hosted; old readdy.ai fallback 400s

      setProperty({
        id: app.id,
        title: listingText(app as TranslatableListing, 'title', lang),
        location: app.location,
        price: Number(app.price_per_night),
        rating: 5.0,
        reviews: 0,
        image: (app.cover_photo_url as string | null) || photos[0],
        images: (app.cover_photo_url && photos[0] !== app.cover_photo_url)
          ? [app.cover_photo_url, ...photos.filter((u: string) => u !== app.cover_photo_url)]
          : photos,
        host: hostName,
        amenities: app.amenities || [],
        // Host text resolved into the reader's language, falling back to what
        // the host wrote when no translation exists yet.
        description: listingText(app as TranslatableListing, 'description', lang),
        bedrooms: app.bedrooms,
        bathrooms: app.bathrooms,
        maxGuests: app.max_guests,
        google_maps_url: app.google_maps_url || null,
        latitude: app.latitude ?? null,
        longitude: app.longitude ?? null,
        address: app.address || null,
        accepted_payment_methods: app.accepted_payment_methods || 'both',
      });
      // Default payment method to whichever the property accepts.
      const acceptedPm = app.accepted_payment_methods || 'both';
      if (acceptedPm === 'online_only') setPaymentMethod('pay_now');
      else setPaymentMethod('pay_at_property');
      setPricingType((app.pricing_type as 'fixed' | 'per_guest') || 'fixed');
      setGuestPricingTiers(app.guest_pricing_tiers || []);
      setIsDbProperty(true);

      const urlCheckIn = searchParams.get('checkIn');
      const urlCheckOut = searchParams.get('checkOut');
      const urlGuests = searchParams.get('guests');
      if (urlCheckIn) setCheckIn(urlCheckIn);
      if (urlCheckOut) setCheckOut(urlCheckOut);
      if (urlGuests) {
        const maxG = app.max_guests ?? 20;
        const clamped = Math.min(parseInt(urlGuests) || 1, maxG);
        setGuests(String(clamped));
      } else {
        // Default to 1 guest (safe default)
        setGuests('1');
      }
    }

    loadProperty();
    // `lang` matters: the host text is resolved into the reader's language while
    // mapping the row, so switching language has to re-resolve it.
  }, [id, navigate, searchParams, lang]);

  // Availability comes from the public RPC: date ranges only (host blocks,
  // imported OTA blocks and occupying bookings), never the underlying records.
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    supabase
      .rpc('get_unavailable_ranges', { p_property_id: id })
      .then(({ data, error }) => {
        if (!cancelled && !error) setUnavailableRanges(parseUnavailableRanges(data));
      });
    return () => { cancelled = true; };
  }, [id]);

  const blockedRanges = useMemo<BlockedRange[]>(
    () => unavailableRanges
      .filter((r) => r.source_kind === 'blocked')
      .map((r, i) => ({ id: `blocked-${i}-${r.start_date}-${r.end_date}`, property_id: String(id ?? ''), start_date: r.start_date, end_date: r.end_date })),
    [unavailableRanges, id],
  );

  const isDateRangeBlocked = useCallback(
    (start: string, end: string): boolean => isStayUnavailable(unavailableRanges, start, end),
    [unavailableRanges],
  );

  const getICalConflictPlatforms = useCallback((_start: string, _end: string): string[] => [], []);

  const calculateNights = () => {
    if (!checkIn || !checkOut) return 0;
    const start = new Date(checkIn);
    const end = new Date(checkOut);
    // Signed diff (no Math.abs): reversed/equal ranges yield <= 0 nights, which the booking guard rejects.
    return Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
  };

  const getPriceForGuests = (guestCount: number): number => {
    if (!property) return 0;
    if (pricingType === 'per_guest' && guestPricingTiers.length > 0) {
      const tier = guestPricingTiers.find(
        (t) => guestCount >= t.min_guests && guestCount <= t.max_guests
      );
      if (tier) return tier.price_per_night;
      // Fallback: use last tier if guest count exceeds all tiers
      const lastTier = guestPricingTiers[guestPricingTiers.length - 1];
      if (lastTier) return lastTier.price_per_night;
    }
    return property.price;
  };

  const currentPricePerNight = getPriceForGuests(parseInt(guests) || 1);
  const getBaseTotalPrice = () => calculateNights() * currentPricePerNight;

  // The host offer that fits the chosen stay — free nights or a percentage,
  // whichever ends up cheaper, and only if the stay falls inside its date
  // window. Before dates are picked this is the easiest deal to reach, so the
  // widget can advertise it up front; with 0 nights it never touches the price.
  //
  // Two separate selections, because they answer different questions:
  //   advertisedOffer — what this cottage is promoting, regardless of dates.
  //                     Keeps the badge on screen when the chosen dates miss
  //                     the window, so the deal doesn't silently disappear.
  //   activeOffer     — the deal these particular dates actually earn, or null.
  const advertisedOffer = findOfferForStay(hostOffers, 0);
  const activeOffer = findOfferForStay(hostOffers, calculateNights(), checkIn, checkOut);
  const offerFreeNights = activeOffer ? freeNightsFor(activeOffer, calculateNights()) : 0;

  // Promos and host offers DO NOT STACK — the guest gets whichever single
  // discount is worth more. The server applies the identical rule (cheapest
  // candidate wins) so the charged amount always matches what is shown here.
  const getTotalPrice = () => {
    const base = getBaseTotalPrice();
    const promoTotal = activePromo ? applyPromoDiscount(base, activePromo.discount_percent) : base;
    const offerTotal = activeOffer && calculateNights() > 0
      ? applyOfferToTotal(activeOffer, currentPricePerNight, calculateNights())
      : base;
    return Math.min(base, promoTotal, offerTotal);
  };

  /** Which discount actually won — decides the line shown in the breakdown. */
  const appliedDiscount: 'offer' | 'promo' | null = (() => {
    const base = getBaseTotalPrice();
    if (base <= 0) return null;
    const promoTotal = activePromo ? applyPromoDiscount(base, activePromo.discount_percent) : base;
    const offerTotal = activeOffer && calculateNights() > 0
      ? applyOfferToTotal(activeOffer, currentPricePerNight, calculateNights())
      : base;
    if (offerTotal < base && offerTotal <= promoTotal) return 'offer';
    if (promoTotal < base) return 'promo';
    return null;
  })();

  // Clear check-out when it's on/before the new check-in (YYYY-MM-DD sorts as date order) to prevent reversed ranges.
  const handleCheckInChange = useCallback((v: string) => {
    setCheckIn(v);
    setCheckOut((prev) => (prev && prev <= v ? '' : prev));
  }, []);

  const handleBackClick = () => {
    if (window.history.length > 1) navigate(-1);
    else navigate('/');
  };

  const handleShare = async () => {
    const siteUrl = import.meta.env.VITE_SITE_URL || 'https://rentcottage.ge';
    const shareUrl = `${siteUrl}/property/${id}`;
    const shareData = {
      title: property?.title ?? 'Georgian Cottage',
      text: `Check out this cottage in ${property?.location ?? 'Georgia'} on RentCottage.ge!`,
      url: shareUrl,
    };
    if (navigator.share && navigator.canShare?.(shareData)) {
      try {
        await navigator.share(shareData);
      } catch {
        // user cancelled — do nothing
      }
    } else {
      try {
        await navigator.clipboard.writeText(shareUrl);
        setShareCopied(true);
        setTimeout(() => setShareCopied(false), 2500);
      } catch {
        // fallback: select text
      }
    }
  };

  const handleBooking = async () => {
    if (isSubmitting) return;

    setBookingErrorCode(null);

    // The widget only offers Book once the visitor can book; this is the
    // backstop if the state changed under it.
    if (eligibility.status === 'signed_out') { openLoginFromWidget(); return; }
    if (eligibility.status === 'phone_missing' || eligibility.status === 'phone_unverified') { setVerifyOpen(true); return; }
    if (cardOnly && (property?.accepted_payment_methods === 'pay_at_property_only' || !FEATURE_FLAGS.ENABLE_PAY_NOW)) { openContactFromWidget(); return; }
    const method = cardOnly ? 'pay_now' : paymentMethod;

    if (!bookingCaptchaToken) {
      setSubmitStatus('error');
      setBookingError(t('property.detail.captchaRequired'));
      return;
    }

    if (!checkIn || !checkOut || !guests) { setSubmitStatus('error'); setBookingError(t('property.detail.fillDatesGuests')); return; }
    const nights = calculateNights();
    if (nights <= 0) { setSubmitStatus('error'); setBookingError(t('property.detail.checkoutAfterCheckin')); return; }

    if (isDateRangeBlocked(checkIn, checkOut)) {
      setSubmitStatus('error');
      setBookingError(t('property.detail.datesUnavailable'));
      return;
    }

    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.user) {
      setSubmitStatus('unauthenticated');
      return;
    }

    const user = session.user;
    const meta = user.user_metadata ?? {};
    const ownName = meta.full_name ?? meta.name ?? `${meta.first_name ?? ''} ${meta.last_name ?? ''}`.trim();
    const trimmedClientName = corporateClientName.trim();
    // Agencies stamp the booking with the client's name; their own email stays so confirmations land with them.
    const fullName = corporateId && trimmedClientName ? trimmedClientName : ownName;

    setIsSubmitting(true);
    setSubmitStatus('idle');
    setBookingError('');

    try {
      const response = await fetch(BOOKING_FN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
          'apikey': import.meta.env.VITE_PUBLIC_SUPABASE_ANON_KEY ?? '',
        },
        // The booker's identity (customer id + email) comes from the session
        // token above, verified server-side; it is not sent in the body.
        body: JSON.stringify({
          user_name: fullName,
          property_id: property.id,
          property_title: property.title,
          property_location: property.location,
          check_in: checkIn,
          check_out: checkOut,
          guests: parseInt(guests),
          price_per_night: currentPricePerNight,
          total_price: getTotalPrice(),
          payment_method: method,
          captcha_token: bookingCaptchaToken,
          corporate_id: corporateId,
        }),
      });

      if (response.ok) {
        const data = await response.json();
        if (data.payAtProperty) {
          setSubmitStatus('success');
          setBookingCaptchaToken('');
        } else if (data.checkoutUrl) {
          window.location.href = data.checkoutUrl;
        } else {
          const msg = `Payment system returned no redirect URL. Response: ${JSON.stringify(data)}`;
          console.error('[handleBooking]', msg);
          setBookingError(t('property.detail.noCheckoutUrl'));
          setSubmitStatus('error');
          setBookingCaptchaToken('');
        }
      } else {
        let errMsg = `HTTP ${response.status}`;
        let errData: { error?: string; retry_at?: string; limit?: number } = {};
        try {
          errData = await response.json();
          errMsg = errData.error ?? errMsg;
        } catch {
          try { errMsg = await response.text(); } catch { /* ignore */ }
        }
        // Booking abuse limits (bog-payment → create_booking_checked). Each
        // tells the guest what happened and what to do; nothing was created.
        const limitMessage = bookingLimitMessage(errMsg, errData, t, lang);
        if (limitMessage) {
          setBookingError(limitMessage);
          setSubmitStatus('error');
          setBookingCaptchaToken('');
          return;
        }
        // Someone else secured these dates first: no payment was started.
        if (response.status === 409 && errMsg === 'DATES_UNAVAILABLE') {
          setBookingError(t('property.detail.datesJustBooked'));
          setSubmitStatus('error');
          setBookingCaptchaToken('');
          return;
        }
        // The server's phone check (profiles.phone_verified). Normally caught
        // when the widget opened; this covers a state change in between.
        // Nothing was created or charged.
        // Phase 3: an email-method guest (international number) pays by card
        // only. The widget already hides pay-at-property; this is the backstop.
        if (response.status === 403 && errMsg === 'EMAIL_METHOD_CARD_ONLY') {
          setPaymentMethod('pay_now');
          setBookingError(t('account.intlPhone.cardOnlyError'));
          setSubmitStatus('error');
          setBookingCaptchaToken('');
          void refreshEligibility(session.user.id);
          return;
        }
        if (response.status === 403 && errMsg === 'PHONE_NOT_VERIFIED') {
          setBookingErrorCode('phone_unverified');
          setBookingError(t('property.detail.phoneNotVerified'));
          setSubmitStatus('error');
          setBookingCaptchaToken('');
          void refreshEligibility(session.user.id);
          return;
        }
        console.error('[handleBooking] Backend error:', errMsg);
        setBookingError(errMsg);
        setSubmitStatus('error');
        setBookingCaptchaToken('');
      }
    } catch (err) {
      const msg = `Network error: ${String(err)}`;
      console.error('[handleBooking]', msg);
      setBookingError(t('property.detail.networkError'));
      setSubmitStatus('error');
      setBookingCaptchaToken('');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!property) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <div className="flex items-center gap-3 text-gray-500">
          <div className="w-5 h-5 flex items-center justify-center animate-spin">
            <i className="ri-loader-4-line text-xl"></i>
          </div>
          <span className="text-sm">{t('property.detail.loading')}</span>
        </div>
      </div>
    );
  }

  // Helper: build embed src for Google Maps
  const getMapEmbedSrc = (): string | null => {
    if (!property) return null;
    if (property.latitude != null && property.longitude != null) {
      return `https://maps.google.com/maps?q=${property.latitude},${property.longitude}&z=15&output=embed`;
    }
    return null;
  };

  const getMapViewUrl = (): string | null => {
    if (!property) return null;
    if (property.google_maps_url) return property.google_maps_url;
    if (property.latitude != null && property.longitude != null) {
      return `https://www.google.com/maps?q=${property.latitude},${property.longitude}`;
    }
    return null;
  };

  const hasLocation = property && (
    property.google_maps_url ||
    (property.latitude != null && property.longitude != null) ||
    property.address
  );

  const siteUrl = import.meta.env.VITE_SITE_URL || 'https://rentcottage.ge';
  // ── What a crawler reads ───────────────────────────────────────────────────
  //
  // These two strings are also written into dist/property/<id>/index.html at
  // build time (scripts/lib/seo.mjs), because SEO.tsx only runs once React has.
  // They must stay byte-identical to what that script produces, or a crawler
  // indexes one title and the reader is shown another;
  // tests/frontend/prerender.test.ts asserts they do.
  // Must stay byte-identical to listingTitle() in scripts/lib/seo.mjs, which
  // writes this same string into the prerendered HTML — see TITLE_SUFFIX there
  // for why the tail is short, and tests/frontend/prerender.test.ts for the
  // assertion that stops the two drifting apart.
  const metaTitle = `${property.title} — ${property.location} | RentCottage.ge`;

  // NO RATING UNLESS IT IS EARNED. This description used to end "· Rating 5",
  // built from the `rating: 5.0` literal above — next to `reviews: 0`. That put
  // a five-star claim in the search snippet of all 101 listings, none of which
  // has a single review. The rule here is the one the AggregateRating below
  // already followed: a rating is shown only when real reviews back it.
  const ratingPart = property.reviews > 0 ? ` · Rating ${property.rating}` : '';
  const metaDescription =
    `Book ${property.title} in ${property.location}, Georgia. ₾${property.price}/night · ` +
    `${property.bedrooms || 1} bedrooms${ratingPart}. ` +
    'Authentic Georgian cottage experience with verified host.';

  // The SAME object the prerendered HTML already carries — see
  // src/lib/listingSchema.ts for why both sides call one builder. If this
  // diverged, the document a crawler indexed and the DOM a reader inspects
  // would describe the cottage differently.
  const propertyJsonLd = buildListingSchema(
    {
      id: property.id,
      title: property.title,
      description: property.description,
      location: property.location,
      address: property.address ?? null,
      price_per_night: property.price,
      bedrooms: property.bedrooms,
      max_guests: property.maxGuests,
      amenities: property.amenities,
      latitude: property.latitude,
      longitude: property.longitude,
    },
    {
      url: `${siteUrl}/property/${property.id}`,
      image: property.image,
      reviews: property.reviews,
      rating: property.rating,
    },
  );

  return (
    <div className="min-h-screen bg-white">
      <SEO
        title={metaTitle}
        description={metaDescription}
        keywords={`${property.location} cottage rental, Georgian cottage ${property.location}, rent cottage Georgia`}
        canonical={`/property/${property.id}`}
        ogType="product"
        ogImage={property.image}
        jsonLd={propertyJsonLd}
      />
      <Header />

      <div className="max-w-[1280px] mx-auto px-4 sm:px-6 py-4 md:py-6 pb-24 lg:pb-8">
        {/* Breadcrumb — back to results */}
        <button
          onClick={handleBackClick}
          className="inline-flex items-center gap-1 text-sm font-semibold text-red-500 hover:text-red-600 mb-3 md:mb-4 cursor-pointer whitespace-nowrap"
        >
          <i className="ri-arrow-left-line"></i>
          {t('property.detail.backToResults')}
        </button>

        {/* Property Title Row */}
        <div className="flex items-start justify-between gap-4 flex-wrap mb-4 md:mb-5">
          <div className="min-w-0">
            <h1 className="text-xl md:text-[32px] font-extrabold text-ink tracking-tight leading-tight notranslate" translate="no">{property.title}</h1>
            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 mt-2 text-[14.5px] text-gray-700">
              <span className="inline-flex items-center gap-1">
                <i className="ri-map-pin-line text-soft"></i>
                {localizePlace(property.location, lang)}
              </span>
              {/* A star and a score only when guests have actually left one.
                  `rating` is a 5.0 literal in the data layer and `reviews` is
                  0 for every listing, so this badge used to read "5.0 · 0
                  reviews" on all 101 — a five-star claim nobody made. With no
                  reviews the listing says so plainly instead. */}
              {property.reviews > 0 ? (
                <span className="inline-flex items-center gap-1 font-bold">
                  <i className="ri-star-fill text-red-500"></i>
                  <span translate="no">{property.rating}</span>
                  <span className="font-semibold text-soft">{t('property.detail.reviewsCount', { count: property.reviews })}</span>
                </span>
              ) : (
                <span className="text-soft">{t('property.reviews.noReviewsYet')}</span>
              )}
              {isDbProperty && (
                <span className="inline-flex items-center gap-1 bg-[#222] text-white text-xs font-bold px-2.5 py-1 rounded-full">
                  <i className="ri-verified-badge-fill"></i>
                  {t('property.detail.verified')}
                </span>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2.5 flex-shrink-0">
            <button
              onClick={handleShare}
              className="inline-flex items-center gap-1.5 border-[1.5px] border-line hover:border-red-500 hover:text-red-500 bg-white text-gray-700 text-[13.5px] font-bold rounded-full px-4 py-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              <i className={shareCopied ? 'ri-check-line text-green-500' : 'ri-share-line'}></i>
              <span className={shareCopied ? 'text-green-600' : ''}>{shareCopied ? t('property.detail.copied') : t('property.detail.share')}</span>
            </button>
            {/* Decorative save — no favorites backend today */}
            <button
              onClick={() => setSaved((v) => !v)}
              aria-pressed={saved}
              className="inline-flex items-center gap-1.5 border-[1.5px] border-line hover:border-red-500 hover:text-red-500 bg-white text-gray-700 text-[13.5px] font-bold rounded-full px-4 py-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              <i className={saved ? 'ri-heart-fill text-red-500' : 'ri-heart-line'}></i>
              <span>{t('property.detail.save')}</span>
            </button>
          </div>
        </div>

        {/* Photo Gallery — main image + thumbnail strip + lightbox */}
        <PropertyGallery images={property.images} title={property.title} />

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 md:gap-8">
          {/* Property Details */}
          <div className="lg:col-span-2">
            {/* Host Info */}
            <div className="flex items-center gap-3.5 border-b border-line pb-5 mb-5 md:pb-6 md:mb-6">
              <div className="w-12 h-12 md:w-[52px] md:h-[52px] rounded-full bg-red-50 text-red-500 font-extrabold text-lg md:text-xl flex items-center justify-center flex-shrink-0 notranslate" translate="no">
                {localizeHostName(property.host, lang)?.trim()?.charAt(0)?.toUpperCase() || 'H'}
              </div>
              <div className="min-w-0">
                <h2 className="text-[16px] font-bold text-ink truncate">{t('property.detail.hostedBy', { host: localizeHostName(property.host, lang) })}</h2>
                <p className="text-[13.5px] text-soft">{t('property.detail.superhostTenure')}</p>
              </div>
              <span className="ml-auto flex-shrink-0 bg-red-50 text-red-500 text-xs font-bold px-2.5 py-1 rounded-full inline-flex items-center gap-1">
                <i className="ri-star-fill"></i>
                {t('property.detail.superhost')}
              </span>
            </div>

            {/* Key facts */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 border-b border-line pb-5 mb-5 md:pb-6 md:mb-6">
              {[
                { icon: 'ri-group-line', label: t('property.detail.factGuests', { count: property.maxGuests || 1 }), sub: t('property.detail.factGuestsSub') },
                { icon: 'ri-hotel-bed-line', label: plural('property.detail.factBedroom', property.bedrooms || 1), sub: t('property.detail.factBedroomSub') },
                { icon: 'ri-drop-line', label: plural('property.detail.factBathroom', property.bathrooms || 1), sub: t('property.detail.factBathroomSub') },
                { icon: 'ri-verified-badge-line', label: t('property.detail.factVerified'), sub: t('property.detail.factVerifiedSub') },
              ].map((fact) => (
                <div key={fact.label} className="bg-[#fafafa] border border-line rounded-xl p-3.5 text-center">
                  <i className={`${fact.icon} text-xl text-ink`}></i>
                  <b className="block text-sm text-ink mt-1">{fact.label}</b>
                  <small className="text-xs text-soft">{fact.sub}</small>
                </div>
              ))}
            </div>

            {/* About this place — full description */}
            <div className="border-b border-line pb-5 mb-5 md:pb-6 md:mb-6">
              <h3 className="text-xl font-extrabold text-ink mb-3.5">{t('property.detail.aboutTitle')}</h3>
              {(() => {
                const fullText = property.description
                  ? property.description
                  : t('property.detail.aboutFallback', { titleLower: property.title.toLowerCase(), location: property.location, host: localizeHostName(property.host, lang) });
                const PREVIEW_LENGTH = 400;
                const isLong = fullText.length > PREVIEW_LENGTH;
                const displayText = !showFullDesc && isLong ? `${fullText.slice(0, PREVIEW_LENGTH).trimEnd()}…` : fullText;
                return (
                  <>
                    <p className="text-[15px] text-gray-700 leading-relaxed whitespace-pre-line">{displayText}</p>
                    {isLong && (
                      <button
                        onClick={() => setShowFullDesc((v) => !v)}
                        className="mt-3 flex items-center gap-1 text-sm font-bold text-red-500 hover:text-red-600 cursor-pointer whitespace-nowrap"
                      >
                        {showFullDesc ? t('property.detail.showLess') : t('property.detail.showMore')}
                        <div className="w-4 h-4 flex items-center justify-center">
                          <i className={`${showFullDesc ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} text-base`}></i>
                        </div>
                      </button>
                    )}
                  </>
                );
              })()}
            </div>

            {/* What this place offers — amenities */}
            {property.amenities && property.amenities.length > 0 && (() => {
              const AMENITY_PREVIEW = 8;
              const isLong = property.amenities.length > AMENITY_PREVIEW;
              const shown = showAllAmenities ? property.amenities : property.amenities.slice(0, AMENITY_PREVIEW);
              return (
              <div className="border-b border-line pb-5 mb-5 md:pb-6 md:mb-6">
                <h3 className="text-xl font-extrabold text-ink mb-3.5">{t('property.detail.offersTitle')}</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">
                  {shown.map((amenity: string) => (
                    <div key={amenity} className="flex items-center gap-2.5 text-[14.5px] text-gray-700">
                      <div className="w-5 h-5 flex items-center justify-center flex-shrink-0">
                        <i className={`${
                          amenity === 'WiFi' ? 'ri-wifi-line' :
                          amenity === 'Kitchen' ? 'ri-restaurant-line' :
                          amenity === 'Fireplace' ? 'ri-fire-line' :
                          amenity === 'Swimming Pool' ? 'ri-water-flash-line' :
                          amenity === 'Parking' ? 'ri-parking-line' :
                          amenity === 'Hot Tub' ? 'ri-drop-line' :
                          amenity === 'Mountain View' ? 'ri-landscape-line' :
                          amenity === 'Lake Access' ? 'ri-water-flash-line' :
                          amenity === 'BBQ Grill' ? 'ri-fire-fill' :
                          amenity === 'Pet Friendly' ? 'ri-bear-smile-line' :
                          amenity === 'Heating' ? 'ri-temp-hot-line' :
                          amenity === 'Air Conditioning' ? 'ri-temp-cold-line' :
                          'ri-checkbox-circle-line'
                        } text-red-500`}></i>
                      </div>
                      <span>{amenityLabel(amenity, t)}</span>
                    </div>
                  ))}
                </div>
                {isLong && (
                  <button
                    onClick={() => setShowAllAmenities((v) => !v)}
                    className="mt-3.5 inline-flex items-center gap-1 text-sm font-bold text-red-500 hover:text-red-600 cursor-pointer whitespace-nowrap"
                  >
                    {showAllAmenities ? t('property.detail.showLess') : t('property.detail.allAmenities', { count: property.amenities.length })}
                    <i className={showAllAmenities ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'}></i>
                  </button>
                )}
              </div>
              );
            })()}

            {/* Location Section */}
            {hasLocation && (
              <div className="border-b border-line pb-5 mb-5 md:pb-6 md:mb-6">
                <h3 className="text-xl font-extrabold text-ink mb-3.5">{t('property.detail.whereTitle')}</h3>

                {/* Address text */}
                {property.address && (
                  <div className="flex items-start gap-2 mb-3">
                    <div className="w-4 h-4 flex items-center justify-center mt-0.5 flex-shrink-0">
                      <i className="ri-map-pin-2-line text-gray-500 text-sm"></i>
                    </div>
                    <p className="text-sm text-gray-700">{property.address}</p>
                  </div>
                )}

                {/* Embedded map */}
                {getMapEmbedSrc() && (
                  <div className="w-full h-64 md:h-80 rounded-xl overflow-hidden border border-gray-200 mb-3">
                    <iframe
                      title="Property location map"
                      src={getMapEmbedSrc()!}
                      width="100%"
                      height="100%"
                      style={{ border: 0 }}
                      allowFullScreen
                      loading="lazy"
                      referrerPolicy="no-referrer-when-downgrade"
                    />
                  </div>
                )}

                {/* View on Google Maps button */}
                {getMapViewUrl() && (
                  <a
                    href={getMapViewUrl()!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-2 px-4 py-2.5 border border-gray-300 hover:border-gray-400 bg-white hover:bg-gray-50 text-gray-700 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <div className="w-4 h-4 flex items-center justify-center">
                      <i className="ri-map-2-line text-red-500"></i>
                    </div>
                    {t('property.detail.viewOnGoogleMaps')}
                    <div className="w-4 h-4 flex items-center justify-center">
                      <i className="ri-external-link-line text-gray-400 text-xs"></i>
                    </div>
                  </a>
                )}
              </div>
            )}

            {/* Per-guest pricing breakdown — fully interactive selector */}
            {pricingType === 'per_guest' && guestPricingTiers.length > 0 && (
              <div className="border-b border-line pb-5 mb-5 md:pb-6 md:mb-6">
                <div className="flex items-center justify-between mb-3 md:mb-4">
                  <h3 className="text-xl font-extrabold text-ink">{t('property.detail.pricingByGuestTitle')}</h3>
                  <span className="text-xs text-gray-400">{t('property.detail.tapToSelect')}</span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {guestPricingTiers.map((tier, idx) => {
                    const guestCount = parseInt(guests) || 1;
                    const isActive = guestCount >= tier.min_guests && guestCount <= tier.max_guests;
                    const selectValue = tier.min_guests === tier.max_guests
                      ? tier.min_guests
                      : tier.min_guests;
                    const ariaLabel = tier.min_guests === tier.max_guests
                      ? plural('property.detail.tierSelectAriaExact', tier.min_guests, { price: tier.price_per_night })
                      : t('property.detail.tierSelectAriaRange', { min: tier.min_guests, max: tier.max_guests, price: tier.price_per_night });
                    return (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setGuests(String(selectValue))}
                        className={`flex items-center justify-between px-3 py-2.5 rounded-xl border text-sm transition-all cursor-pointer whitespace-nowrap focus:outline-none focus:ring-2 focus:ring-red-400 ${
                          isActive
                            ? 'border-red-400 bg-red-50 font-semibold ring-1 ring-red-300'
                            : 'border-gray-200 bg-gray-50 text-gray-600 hover:border-gray-300 hover:bg-gray-100'
                        }`}
                        aria-pressed={isActive}
                        aria-label={ariaLabel}
                      >
                        <span className={`flex items-center gap-1 ${isActive ? 'text-red-700' : ''}`}>
                          <i className="ri-user-line text-xs"></i>
                          {tier.min_guests === tier.max_guests
                            ? plural('property.booking.guestOption', tier.min_guests)
                            : `${tier.min_guests}–${tier.max_guests}`}
                        </span>
                        <span className={`font-semibold ${isActive ? 'text-red-700' : 'text-gray-700'}`}>₾{tier.price_per_night}</span>
                      </button>
                    );
                  })}
                </div>
                <p className="text-xs text-gray-400 mt-2 flex items-center gap-1">
                  <i className="ri-information-line"></i>
                  {t('property.detail.tierUpdateNote')}
                </p>
              </div>
            )}

            {/* What this host offers — renders nothing when there are none */}
            <PropertyActivities propertyId={String(property.id)} />

            {/* Reviews */}
            <div className="mb-4 md:mb-6">
              <PropertyReviews propertyId={property.id} isDbProperty={isDbProperty} />
            </div>
          </div>

          {/* Booking Widget — desktop sidebar + mobile bottom sheet */}
          <div className="lg:col-span-1">
            <BookingWidget
              property={property}
              pricingType={pricingType}
              guestPricingTiers={guestPricingTiers}
              blockedRanges={blockedRanges}
              icalBlockedRanges={NO_ICAL_RANGES}
              checkIn={checkIn}
              checkOut={checkOut}
              guests={guests}
              onCheckInChange={handleCheckInChange}
              onCheckOutChange={setCheckOut}
              onGuestsChange={setGuests}
              isSubmitting={isSubmitting}
              submitStatus={submitStatus}
              bookingError={bookingError}
              bookingErrorCode={bookingErrorCode}
              paymentMethod={paymentMethod}
              onPaymentMethodChange={setPaymentMethod}
              onBook={handleBooking}
              isDateRangeBlocked={isDateRangeBlocked}
              getICalConflictPlatforms={getICalConflictPlatforms}
              currentPricePerNight={currentPricePerNight}
              calculateNights={calculateNights}
              getTotalPrice={getTotalPrice}
              activePromo={appliedDiscount === 'promo' ? activePromo : null}
              activeOffer={activeOffer ?? advertisedOffer}
              offerFreeNights={appliedDiscount === 'offer' ? offerFreeNights : 0}
              offerApplied={appliedDiscount === 'offer'}
              offerEarned={Boolean(activeOffer)}
              onCaptchaVerify={(token) => setBookingCaptchaToken(token)}
              onCaptchaExpire={() => setBookingCaptchaToken('')}
              captchaToken={bookingCaptchaToken}
              corporateMode={!!corporateId}
              corporateClientName={corporateClientName}
              onCorporateClientNameChange={setCorporateClientName}
              eligibility={eligibility}
              onVerifyPhone={() => setVerifyOpen(true)}
              onLogIn={openLoginFromWidget}
              onContact={openContactFromWidget}
              phoneJustVerified={phoneJustVerified}
            />
          </div>
        </div>
      </div>

      {/* Footer — shared component (owns Contact + Cancellation modals) */}
      <Footer />

      {/* Inline fixes from the booking widget. Both keep the page — and the
          chosen dates and guests — exactly as they are. */}
      <PhoneVerifyModal
        open={verifyOpen && !!eligibilityUserId}
        userId={eligibilityUserId}
        initialPhone={eligibility.status === 'phone_unverified' ? eligibility.phone : ''}
        title={t('property.booking.verifyModalTitle')}
        reason={t('property.booking.verifyModalReason')}
        onVerified={handlePhoneVerified}
        onClose={() => setVerifyOpen(false)}
      />
      <AuthModals
        showLogin={authView === 'login'}
        showSignup={authView === 'signup'}
        onCloseLogin={closeAuth}
        onCloseSignup={closeAuth}
        onSwitchToSignup={() => setAuthView('signup')}
        onSwitchToLogin={() => setAuthView('login')}
      />
      <ContactModal
        isOpen={contactPrefill !== null}
        onClose={() => setContactPrefill(null)}
        initialSubject={contactPrefill?.subject}
        initialMessage={contactPrefill?.message}
      />
    </div>
  );
}

import mongoose from 'mongoose';

/**
 * Platform-wide settings an admin can change without a deploy: the host plan,
 * commission, tax rates and payout timing. There is exactly one document
 * (key: 'platform'); read and write it through services/settings.service.js.
 *
 * Money is in paise (integer). Percentages are plain numbers (18 = 18%).
 */
const cancellationRuleSchema = new mongoose.Schema({
  hoursBefore: { type: Number, required: true, min: 0 },
  refundPct:   { type: Number, required: true, min: 0, max: 100 },
}, { _id: false });

const staySlabSchema = new mongoose.Schema({
  // Nightly room price up to and including this amount uses `ratePct`.
  // null on the last slab = no upper limit.
  uptoNightlyPaise: { type: Number, default: null },
  ratePct: { type: Number, required: true },
}, { _id: false });

const hostPlanOptionSchema = new mongoose.Schema({
  id:            { type: String, required: true },
  name:          { type: String, required: true },
  description:   { type: String, default: '' },
  pricePaise:    { type: Number, required: true },  // before GST
  durationCount: { type: Number, required: true },
  durationUnit:  { type: String, enum: ['month', 'year'], required: true },
  onSale:        { type: Boolean, default: true },   // off: hidden from hosts, kept for history
  recommended:   { type: Boolean, default: false },  // at most one; highlighted in the app
}, { _id: false });

const platformSettingsSchema = new mongoose.Schema({
  key: { type: String, default: 'platform', unique: true },

  hostPlan: {
    // The plans hosts choose from, in display order. Each gives the same
    // hosting access; they differ by price and length. Left unset on settings
    // saved before plans became a list: the single plan below is read in its
    // place (services/hostPlanOptions.js) until an admin saves the list.
    plans: { type: [hostPlanOptionSchema], default: undefined },

    // The single plan used before `plans` existed. Read only when `plans` is
    // empty; not changed by the admin panel any more.
    name:          { type: String, default: 'Host plan' },
    pricePaise:    { type: Number, default: 9900 },      // ₹99, before GST
    durationCount: { type: Number, default: 1 },
    durationUnit:  { type: String, enum: ['month', 'year'], default: 'year' },
    // Off until the business is ready to charge hosts. While off, hosting and
    // listing visibility work exactly as before.
    required:      { type: Boolean, default: false },
    // A host can renew once their plan ends within this many days.
    renewWindowDays: { type: Number, default: 30 },
  },

  commission: {
    // 0 until an admin sets the launch rate, so deploying charges nothing new.
    defaultPct: { type: Number, default: 0 },
    minPct:     { type: Number, default: 0 },
    maxPct:     { type: Number, default: 50 },
  },

  tax: {
    // Off until the company has a GSTIN. While off, no GST, TDS or TCS is
    // charged or deducted anywhere.
    enabled:            { type: Boolean, default: false },
    subscriptionGstPct: { type: Number, default: 18 },
    commissionGstPct:   { type: Number, default: 18 },
    stayGstSlabs: {
      type: [staySlabSchema],
      default: () => [
        { uptoNightlyPaise: 750000, ratePct: 5 },  // up to ₹7,500 a night
        { uptoNightlyPaise: null, ratePct: 18 },   // above
      ],
    },
    tdsPct: { type: Number, default: 0.1 },  // income tax deducted from host payouts
    tcsPct: { type: Number, default: 0.5 },  // GST collected at source, registered hosts only
  },

  payout: {
    delayHoursAfterCheckIn: { type: Number, default: 24 },
    checkInTimeIst:         { type: String, default: '12:00' }, // HH:mm, India time
  },

  // Cancellation policies (services/refundPolicy.service.js). Each rule:
  // cancel at least `hoursBefore` hours before check-in to get `refundPct` %
  // back. Unset policies use the built-in rules. Bookings keep a copy of the
  // terms they were made under.
  cancellation: {
    // Refund deadlines count back from this time on the check-in day (India
    // time). Separate from payout.checkInTimeIst.
    checkInTimeIst: { type: String, default: '12:00' },
    policies: {
      flexible: { type: [cancellationRuleSchema], default: undefined },
      moderate: { type: [cancellationRuleSchema], default: undefined },
      strict:   { type: [cancellationRuleSchema], default: undefined },
    },
  },

  // The company's own details, printed on invoices.
  business: {
    legalName: { type: String, default: '' },
    gstin:     { type: String, default: '' },
    stateCode: { type: String, default: '' }, // 2-digit GST state code, e.g. '29'
    pan:       { type: String, default: '' },
    tan:       { type: String, default: '' },
    address:   { type: String, default: '' },
    // SAC codes printed on invoices. The defaults are common choices;
    // the company's accountant should confirm them.
    sacStay:       { type: String, default: '996311' }, // room or unit accommodation
    sacCommission: { type: String, default: '998599' }, // other support services
    sacHostPlan:   { type: String, default: '998599' },
  },

  updatedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
}, { timestamps: true });

const PlatformSettings = mongoose.model('PlatformSettings', platformSettingsSchema);

export default PlatformSettings;

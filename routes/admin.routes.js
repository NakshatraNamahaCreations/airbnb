import express from 'express';
import { authenticateAdmin, authorizeAdminRoles } from '../middlewares/authMiddleware.js';
import { adminLoginIpLimiter, adminLoginLimiter } from '../middlewares/rateLimit.js';
import {
  adminLogin, adminLogout, getMe, updateMe, signOutEverywhere,
  getUserById, updateUser, suspendUser, activateUser, deleteUser, getHostImpact,
  upgradeToHost, downgradeFromHost, getUserBookings, createHost, updateHost,
  approveListing, rejectListing, pauseListing, activateListing,
  cancelBookingByAdmin,
  refundPayment,
  markOwedRefundPaidOutside,
  dashboardOverview,
} from '../controllers/admin.controller.js';
import { listAdmins, adminsSummary, createAdmin, updateAdmin, deleteAdmin } from '../controllers/adminManage.controller.js';
import { listAuditLogs, auditSummary } from '../controllers/auditAdmin.controller.js';
import { globalSearch, attention } from '../controllers/adminSearch.controller.js';
import { listUsers, usersSummary } from '../controllers/userAdmin.controller.js';
import { listBookings, bookingsSummary, getBookingAdmin } from '../controllers/bookingAdmin.controller.js';
import { listPayments, paymentsSummary, getPaymentAdmin } from '../controllers/paymentAdmin.controller.js';
import { listListings, listingsSummary, listingCities, getListingAdmin } from '../controllers/listingAdmin.controller.js';
import {
  getSettings, updateSettings, getUserSubscription, grantHostPlan, revokeHostPlan,
} from '../controllers/adminPlatform.controller.js';
import {
  adminGetTaxProfile, adminRevealTaxProfile, adminVerifyPayoutAccount,
} from '../controllers/hostProfile.controller.js';
import { presignPropertyProofView } from '../controllers/upload.controller.js';
import { setHostCommission, setListingCommission, getListingCommission } from '../controllers/commission.controller.js';
import {
  listDue, listUpcoming, payoutsSummary, createPayout, listPayouts, getPayout, markPaid, cancelPayout, exportPending, adminHostEarnings,
} from '../controllers/payout.controller.js';
import { downloadReport } from '../controllers/taxReport.controller.js';
import { getKycReview, overrideKycStep, revealKycDocuments, listKycQueue, kycQueueSummary } from '../controllers/kycAdmin.controller.js';
import { listFeedbacks, feedbackSummary, deleteFeedback } from '../controllers/feedbackAdmin.controller.js';
import { adminLink as adminInvoiceLink } from '../controllers/invoice.controller.js';
import {
  listFeaturedAdmin, previewFeaturedArea, createFeaturedAdmin, updateFeaturedAdmin, deleteFeaturedAdmin, reorderFeaturedAdmin, presignFeaturedImage,
} from '../controllers/featuredAdmin.controller.js';
import {
  listSuggestionsAdmin, previewSuggestion, createSuggestionAdmin, updateSuggestionAdmin, deleteSuggestionAdmin,
  reorderSuggestionsAdmin, bulkSuggestionsAdmin, presignSuggestionImage,
} from '../controllers/suggestionAdmin.controller.js';

const router = express.Router();

/* public admin endpoints */
router.post('/login', adminLoginIpLimiter, adminLoginLimiter, adminLogin);

/* everything below requires a valid admin token */
router.use(authenticateAdmin);

router.post('/logout', adminLogout);
router.get('/me', getMe);
router.patch('/me', updateMe);
router.post('/me/sign-out-everywhere', signOutEverywhere);

/* platform settings (host plan, commission, tax, payouts) */
router.get('/settings', getSettings);
router.patch('/settings', authorizeAdminRoles('super_admin'), updateSettings);

/* dashboard */
router.get('/dashboard/overview', dashboardOverview);

/* top bar: search and what needs attention (every admin role; read-only) */
router.get('/search', globalSearch);
router.get('/attention', attention);

/* admin management (super_admin only) */
router.get('/admins/summary', authorizeAdminRoles('super_admin'), adminsSummary);
router.get('/admins', authorizeAdminRoles('super_admin'), listAdmins);
router.post('/admins', authorizeAdminRoles('super_admin'), createAdmin);
router.patch('/admins/:id', authorizeAdminRoles('super_admin'), updateAdmin);
router.delete('/admins/:id', authorizeAdminRoles('super_admin'), deleteAdmin);

/* hosts (admin-created users with host role) */
router.post('/hosts', authorizeAdminRoles('super_admin', 'admin'), createHost);
router.patch('/hosts/:id', authorizeAdminRoles('super_admin', 'admin'), updateHost);

/* users */
router.get('/users', listUsers);
router.get('/users/summary', usersSummary);
router.get('/users/:id', getUserById);
router.patch('/users/:id', authorizeAdminRoles('super_admin', 'admin'), updateUser);
router.get('/users/:id/host-impact', getHostImpact);
router.post('/users/:id/suspend', authorizeAdminRoles('super_admin', 'admin'), suspendUser);
router.post('/users/:id/activate', authorizeAdminRoles('super_admin', 'admin'), activateUser);
router.delete('/users/:id', authorizeAdminRoles('super_admin', 'admin'), deleteUser);
router.post('/users/:id/upgrade-to-host', authorizeAdminRoles('super_admin', 'admin'), upgradeToHost);
router.post('/users/:id/downgrade-from-host', authorizeAdminRoles('super_admin', 'admin'), downgradeFromHost);
router.post('/users/:id/grant-premium', authorizeAdminRoles('super_admin', 'admin'), grantHostPlan);
router.post('/users/:id/revoke-host-plan', authorizeAdminRoles('super_admin', 'admin'), revokeHostPlan);
router.get('/users/:id/host-tax-profile', adminGetTaxProfile);
router.post('/users/:id/host-tax-profile/reveal', authorizeAdminRoles('super_admin', 'admin'), adminRevealTaxProfile);
router.post('/users/:id/payout-account/verify', authorizeAdminRoles('super_admin', 'admin'), adminVerifyPayoutAccount);
router.get('/listings/:id/property-proof', presignPropertyProofView);
router.patch('/users/:id/commission', authorizeAdminRoles('super_admin', 'admin'), setHostCommission);
router.get('/listings/:id/commission', getListingCommission);
router.patch('/listings/:id/commission', authorizeAdminRoles('super_admin', 'admin'), setListingCommission);

/* host payouts */
router.get('/payouts/due', listDue);
router.get('/payouts/upcoming', listUpcoming);
router.get('/payouts/summary', payoutsSummary);
router.get('/payouts/export.csv', authorizeAdminRoles('super_admin'), exportPending);
router.get('/payouts', listPayouts);
router.post('/payouts', authorizeAdminRoles('super_admin', 'admin'), createPayout);
router.get('/payouts/:id', getPayout);
router.post('/payouts/:id/mark-paid', authorizeAdminRoles('super_admin', 'admin'), markPaid);
router.post('/payouts/:id/cancel', authorizeAdminRoles('super_admin', 'admin'), cancelPayout);
router.get('/users/:id/earnings', adminHostEarnings);

/* monthly tax reports (CSV) */
router.get('/reports/:type', authorizeAdminRoles('super_admin'), downloadReport);

/* printable invoices and credit notes */
router.get('/invoices/link', adminInvoiceLink);
router.get('/users/:id/subscription', getUserSubscription);
router.get('/users/:id/bookings', getUserBookings);

/* listings */
router.get('/listings', listListings);
router.get('/listings/summary', listingsSummary);
router.get('/listings/cities', listingCities);
router.get('/listings/:id', getListingAdmin);
router.post('/listings/:id/approve', authorizeAdminRoles('super_admin', 'admin'), approveListing);
router.post('/listings/:id/reject', authorizeAdminRoles('super_admin', 'admin'), rejectListing);
router.post('/listings/:id/pause', authorizeAdminRoles('super_admin', 'admin'), pauseListing);
router.post('/listings/:id/activate', authorizeAdminRoles('super_admin', 'admin'), activateListing);

/* bookings */
router.get('/bookings', listBookings);
router.get('/bookings/summary', bookingsSummary);
router.get('/bookings/:id', getBookingAdmin);
router.post('/bookings/:id/cancel', authorizeAdminRoles('super_admin', 'admin'), cancelBookingByAdmin);

/* payments */
router.get('/payments', listPayments);
router.get('/payments/summary', paymentsSummary);
router.get('/payments/:id', getPaymentAdmin);
router.post('/payments/:id/refund', authorizeAdminRoles('super_admin', 'admin'), refundPayment);
router.post('/payments/:id/refund-owed/paid-outside', authorizeAdminRoles('super_admin', 'admin'), markOwedRefundPaidOutside);

/* feedbacks */
router.get('/feedbacks/summary', feedbackSummary);
router.get('/feedbacks', listFeedbacks);
router.delete('/feedbacks/:id', authorizeAdminRoles('super_admin', 'admin'), deleteFeedback);

/* featured areas (the app's home screen rows) */
router.get('/featured-areas', listFeaturedAdmin);
router.get('/featured-areas/preview', previewFeaturedArea);
router.post('/featured-areas', authorizeAdminRoles('super_admin', 'admin'), createFeaturedAdmin);
router.post('/featured-areas/image', authorizeAdminRoles('super_admin', 'admin'), presignFeaturedImage);
router.put('/featured-areas/order', authorizeAdminRoles('super_admin', 'admin'), reorderFeaturedAdmin);
router.patch('/featured-areas/:id', authorizeAdminRoles('super_admin', 'admin'), updateFeaturedAdmin);
router.delete('/featured-areas/:id', authorizeAdminRoles('super_admin', 'admin'), deleteFeaturedAdmin);

/* suggested destinations (the app's home screen photo cards) */
router.get('/suggested-destinations', listSuggestionsAdmin);
router.get('/suggested-destinations/preview', previewSuggestion);
router.post('/suggested-destinations', authorizeAdminRoles('super_admin', 'admin'), createSuggestionAdmin);
router.post('/suggested-destinations/bulk', authorizeAdminRoles('super_admin', 'admin'), bulkSuggestionsAdmin);
router.post('/suggested-destinations/image', authorizeAdminRoles('super_admin', 'admin'), presignSuggestionImage);
router.put('/suggested-destinations/order', authorizeAdminRoles('super_admin', 'admin'), reorderSuggestionsAdmin);
router.patch('/suggested-destinations/:id', authorizeAdminRoles('super_admin', 'admin'), updateSuggestionAdmin);
router.delete('/suggested-destinations/:id', authorizeAdminRoles('super_admin', 'admin'), deleteSuggestionAdmin);

/* kyc */
router.get('/kyc', listKycQueue);
router.get('/kyc/summary', kycQueueSummary);
router.get('/kyc/:id', getKycReview);
router.post('/kyc/:id/override', authorizeAdminRoles('super_admin', 'admin'), overrideKycStep);
router.post('/kyc/:id/documents', authorizeAdminRoles('super_admin', 'admin'), revealKycDocuments);

/* audit log */
router.get('/audit-logs/summary', authorizeAdminRoles('super_admin', 'admin'), auditSummary);
router.get('/audit-logs', authorizeAdminRoles('super_admin', 'admin'), listAuditLogs);

export default router;

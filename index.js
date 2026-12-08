import "dotenv/config"; // MUST be the very first import so env vars are available before any module reads process.env at load time (e.g. config/s3Client.js)
import express from "express";
import cookieParser from "cookie-parser";
import { connectDB } from "./config/db.js";
import cors from "cors";
import { apiLogger } from "./utils/logger.js";
import morgan from "morgan";
import compression from "compression";
import helmet from "helmet";
import { checkConfig } from "./utils/configCheck.js";

import authRoutes from "./routes/auth.routes.js";
import userRoutes from "./routes/user.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import listingRoutes from "./routes/listing.routes.js";
import uploadRoutes from "./routes/upload.routes.js";
import wishlistRoutes from "./routes/wishlist.routes.js";
import bookingsRoutes from "./routes/booking.routes.js";
import featuredRoutes from "./routes/featured.routes.js";
import feedbackRoutes from "./routes/feedback.routes.js";
import suggestionRoutes from "./routes/suggestion.routes.js";
import kycRoutes from "./routes/kyc.routes.js";
import ipvRoutes from "./routes/ipv.routes.js";
import subscriptionRoutes from "./routes/subscription.routes.js";
import webhookRoutes from "./routes/webhook.routes.js";
import hostRoutes from "./routes/host.routes.js";
import invoiceRoutes from "./routes/invoice.routes.js";
import expiryJob from "./services/expiryJob.service.js";
import availability from "./services/availability.service.js";

const PORT = process.env.PORT || 9000;

// DB
try {
  await connectDB();
} catch (err) {
  console.error("❌ DB connection failed:", err.message);
  process.exit(1);
}

checkConfig();

const app = express();

// One nginx in front: the client's address is the last X-Forwarded-For entry,
// the one nginx adds. Needed for per-address rate limits and the audit log's
// IP. TRUST_PROXY overrides the hop count (0 when nothing is in front).
// Safe only if nginx sets the header itself:
//   proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
const trustProxy = Number(process.env.TRUST_PROXY ?? 1);
app.set("trust proxy", Number.isInteger(trustProxy) && trustProxy >= 0 ? trustProxy : 1);

// Security headers. The API serves JSON to the app and the admin panel on
// other sites, so resources may be read cross-origin. The invoice page sets
// its own Content-Security-Policy, which replaces helmet's.
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

app.use(compression());
app.use(morgan("dev"));
app.use(cookieParser());

// IMPORTANT: webhook route is mounted BEFORE express.json() so the raw body
// remains untouched for HMAC signature verification.
app.use("/api/v1/payments/razorpay/webhook", webhookRoutes);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
  cors({
    origin: function (origin, callback) {
      const allowedOrigins = [
        "https://api.stayfinderindia.net",
        "https://api.stayfinder.com",
        "https://api.stayfinder.in",
        "https://stay-finder-admin-panel.netlify.app",
      ];

      if (process.env.FRONTEND_URLS) {
        const envOrigins = process.env.FRONTEND_URLS.split(",").map((url) =>
          url.trim(),
        );
        allowedOrigins.push(...envOrigins);
      }

      // Local addresses only when NODE_ENV is exactly "development". The live
      // server must never accept a page running on someone's own machine.
      const isDevLocal =
        process.env.NODE_ENV === "development" &&
        origin &&
        /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?$/.test(origin);

      if (!origin || allowedOrigins.includes(origin) || isDevLocal) {
        callback(null, true);
      } else {
        console.log(`origin blocked: ${origin}`);
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    // Let the admin panel read file names and the skipped-payouts count on downloads.
    exposedHeaders: ["Content-Disposition", "X-Skipped-Payouts"],
  }),
);

// routes
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/admin", adminRoutes);
app.use("/api/v1/users", userRoutes);
app.use("/api/v1/listings", listingRoutes);
app.use("/api/v1/wishlists", wishlistRoutes);
app.use("/api/v1/bookings", bookingsRoutes);
app.use("/api/v1/uploads", uploadRoutes);
app.use("/api/v1/featured-areas", featuredRoutes);
app.use("/api/v1/suggested-destinations", suggestionRoutes);
app.use("/api/v1/feedbacks", feedbackRoutes);
app.use("/api/v1/identity-verifications", kycRoutes);
app.use("/api/v1/ipv-verifications", ipvRoutes);
app.use("/api/v1/subscriptions", subscriptionRoutes);
app.use("/api/v1/hosts", hostRoutes);
app.use("/api/v1/invoices", invoiceRoutes);

app.get("/", (req, res) => {
  return res.status(200).json({ message: "Hello from air-bnb clone v1" });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

// GLOBAL ERROR HANDLER
app.use((err, req, res, next) => {
  console.log(`inside global err() -> err: ${JSON.stringify(err)}`);
  console.log("err msg: ", err.message);

  if (req.timedout) {
    apiLogger.info("Request timed out");
    err.message = "Request timed out ***";
  }

  if (!err) {
    err = new Error("Internal server error");
    err.statusCode = 500;
  }

  err.statusCode = err.statusCode || 500;

  res.status(err.statusCode).json({
    code: err.code,
    message: err.message,
    stack: process.env.NODE_ENV === "development" ? err.stack : undefined,
  });
});

app.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT}`);
  expiryJob.start();
  // Give bookings confirmed before the double-booking guard existed their
  // night rows. Does nothing once they all have them.
  availability.backfillNights()
    .then((r) => {
      if (r.conflicts) console.warn(`availability backfill: ${r.conflicts} overlapping bookings need review`);
    })
    .catch((err) => console.error("availability backfill failed:", err.message));
});

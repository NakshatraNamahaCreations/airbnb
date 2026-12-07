import mongoose from "mongoose";
import { LANGUAGES } from "../constants/enums.js";
import { type } from "os";

const PanSchema = new mongoose.Schema({
  panNumber: { type: String },
  nameOnPan: { type: String }, // optional
  panImage: { type: String }, // PAN PDF/image URL
});

const AadhaarSchema = new mongoose.Schema({
  name: { type: String },
  fatherName: { type: String },
  dob: { type: String },
  gender: { type: String },
  country: { type: String },
  dist: { type: String },
  state: { type: String },
  pincode: { type: String },
  house: { type: String },
  locality: { type: String },
  address: { type: String }, // masked/full address
  maskedAadhaar: { type: String }, // e.g., xxxxxxxx7845
  aadharAddress: { type: String }, // full masked address from Meon
  aadharFile: { type: String }, // https://.../AADHAR.pdf
  aadharImage: { type: String }, // https://.../Photo.jpg
  aadharXml: { type: String }, // XML link
  aadharImg: { type: String }, // alternative image path
  dateTime: { type: String }, // from "date_time"
});

const MeonKycSchema = new mongoose.Schema(
  {
    // The DigiLocker session started for this user. The callback is only
    // accepted when it presents these exact values, which ties a KYC result to
    // the account that asked for it. Never returned by normal queries.
    clientToken: { type: String, select: false },
    state: { type: String, select: false },
    redirectUrl: { type: String },
    lastInitiatedAt: { type: Date },
    status: {
      type: String,
      enum: [
        "not_started",
        "token_generated",
        "link_generated",
        "permission_granted",
        "data_fetched",
        "verified",
        "failed",
      ],
      default: "not_started",
    },
    aadhaar: AadhaarSchema,
    pan: PanSchema,
    lastResponse: Object, // raw data from Meon
    completedAt: Date,
    failureReason: { type: String }, // e.g. 'aadhaar_in_use'
  },
  {
    _id: false,
    timestamps: true,
  }
);
const userSchema = mongoose.Schema(
  {
    phone: { type: String, unique: true, required: true },
    email: { type: String, unique: true, sparse: true },
    name: { type: String, required: false },
    dateOfBirth: { type: Date, required: false },
    // Role system
    roles: {
      type: [String],
      enum: ["guest", "host", "admin"],
      default: "guest",
    },
    status: {
      type: String,
      enum: ["active", "suspended", "deleted"],
      default: "active",
      index: true,
    },
    suspendedAt: { type: Date },
    suspensionReason: { type: String },

    // Bumped on suspend / delete; tokens carry the value
    // they were issued with, so older tokens stop working immediately.
    tokenVersion: { type: Number, default: 0 },

    // Deletion is soft. On delete, `phone`/`email` are replaced with tombstone
    // values so the same number and email can register a fresh account; the
    // originals are kept here for support and audit.
    deletedAt: { type: Date },
    deletedBy: { type: String, enum: ['self', 'admin'] },
    deletedPhone: { type: String },
    deletedEmail: { type: String },

    profile: {
      age: { type: Number },
      gender: { type: String },
      location: { type: String }, // Optional, for additional profile info if needed
      // Add more fields based on your needs, such as phone number, bio, etc.
    },
    preferences: { type: Map, of: String, default: {} }, // guest personal prefs
    language: { type: String, enum: LANGUAGES, default: 'en' }, // app UI language
    profileImage: { type: String }, // profile photo URL (S3), same on every device
    recentlyViewed: [
      {
        listing: { type: mongoose.Schema.Types.ObjectId, ref: "Listing" },
        viewedAt: { type: Date, default: Date.now },
      },
    ],


    hostProfile: {
     
      // Tax details a host gives before listing (see services/hostTaxProfile.service.js).
      // The full PAN is stored encrypted and never returned by normal queries.
      tax: {
        entityType: { type: String, enum: ["individual", "huf", "firm", "company", "other"] },
        panEnc: { type: String, select: false },
        panLast4: { type: String },
        nameOnPan: { type: String },
        panSource: { type: String, enum: ["digilocker", "manual"] },
        gstStatus: { type: String, enum: ["registered", "unregistered"] },
        gstin: { type: String },
        // Unregistered hosts declare they are not required to register for
        // GST, once per financial year (e.g. "2026-27").
        gstDeclarationVersion: { type: String },
        gstDeclarationFy: { type: String },
        gstDeclarationAcceptedAt: { type: Date },
        billingAddress: {
          line1: { type: String },
          city: { type: String },
          state: { type: String },
          pincode: { type: String },
        },
        stateCode: { type: String }, // 2-digit GST state code of the billing state
        hostAgreementVersion: { type: String },
        hostAgreementAcceptedAt: { type: Date },
        updatedAt: { type: Date },
      },
      // Where payouts go. The full account number is stored encrypted.
      payoutDetails: {
        holderName: { type: String },
        accountNumberEnc: { type: String, select: false },
        accountLast4: { type: String },
        ifsc: { type: String },
        bankName: { type: String },
        verified: { type: Boolean, default: false },
        updatedAt: { type: Date },
      },
      // Commission % for every listing of this host, overriding the platform
      // default. A listing's own override wins over this.
      commissionPct: { type: Number, min: 0, max: 100 },
      documents: [String], // e.g., ID proof, property verification
      // When this host's plan ends (kept in step by hostPlan.service). Unset = no plan.
      subscriptionActiveUntil: { type: Date },
      wishlistIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Wishlist" }], // enforce max 10–20
    },
    aadhaar: { type: Boolean, default: false },
    face: { type: Boolean, default: false },
    faceUrl: { type: String, default: "" },
    faceMatchPercent: { type: Number, default: 0 },
    // Meon transaction of the face verification this user started; the
    // result is only accepted for this transaction.
    faceTxnId: { type: String },
    faceStartedAt: { type: Date },
    // The last admin override of each KYC step. A face failed by an admin
    // looks like "not done" in the flags alone, so this tells them apart.
    kycOverrides: {
      aadhaar: { status: { type: String, enum: ['verified', 'failed'] }, at: { type: Date } },
      face: { status: { type: String, enum: ['verified', 'failed'] }, at: { type: Date } },
    },

    // identity verifications
    meonKyc: { type: MeonKycSchema, default: () => ({}) },
  },
  { timestamps: true }
);

const User = mongoose.model("User", userSchema);

export default User;

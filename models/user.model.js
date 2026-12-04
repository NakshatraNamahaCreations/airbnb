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
    // clientToken: { type: String },
    // state: { type: String },
    // txnId: { type: String },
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
     
      payoutDetails: {
        bankName: String,
        accountNumber: String,
        ifsc: String,
      },
      documents: [String], // e.g., ID proof, property verification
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

    // identity verifications
    meonKyc: { type: MeonKycSchema, default: () => ({}) },
  },
  { timestamps: true }
);

const User = mongoose.model("User", userSchema);

export default User;

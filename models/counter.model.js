import mongoose from 'mongoose';

/** A named sequence, e.g. 'SUB/2026-27'. Incremented atomically. */
const counterSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  seq: { type: Number, default: 0 },
}, { timestamps: true });

const Counter = mongoose.model('Counter', counterSchema);

export default Counter;

// The app's read-only view. Admins manage suggestions in suggestionAdmin.controller.js.
import Suggestion from '../models/suggestion.model.js';
import { escapeRegex } from '../utils/pagination.js';

const getSuggested = async(req, res, next) => {
  try {
    const { q, page = 1, limit = 20, isActive } = req.query;

    const filter = {};
    if (q) filter.place = { $regex: escapeRegex(q), $options: 'i' };
    // The app asks without isActive: it gets active destinations only.
    if (isActive === 'true' || isActive === 'false') filter.isActive = isActive === 'true' ? { $ne: false } : false;
    else if (isActive !== 'all') filter.isActive = { $ne: false };

    const skip = (Number(page) - 1) * Number(limit);
    const [items, total] = await Promise.all([
      Suggestion.find(filter).sort({ order: 1, createdAt: -1, _id: -1 }).skip(skip).limit(Number(limit)),
      Suggestion.countDocuments(filter),
    ]);

    res.status(200).json({
      pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / Number(limit)) },
      data: items,
    });
  } catch (err) { next(err); }
};

const getSuggestedById = async(req, res, next) => {
  try {
    const doc = await Suggestion.findById(req.params.id);

    if (!doc) return res.status(404).json({ message: 'Not found' });

    res.status(200).json({ data: doc });
  } catch (err) { next(err); }
};

export { getSuggested, getSuggestedById };

import jwt from 'jsonwebtoken';

const generateToken = (userId, userRoles, email, tokenVersion = 0) => {

  const token = jwt.sign({
    userId,
    userRoles,  // Include user role for authorization in other services
    email,     // Optional, can be helpful in logs or dashboards
    tv: tokenVersion, // must match User.tokenVersion (see authenticate)
  }, process.env.JWT_SECRET, {
    expiresIn: '30d',
  });



  return token;
};

// tokenVersion must match Admin.tokenVersion (see authenticateAdmin); raising
// it on the admin signs out every session issued before.
const generateAdminToken = (res, adminId, email, tokenVersion = 0) => {
  const token = jwt.sign(
    {
      userId: adminId,
      userRoles: "admin",
      email,
      tv: tokenVersion,
    },
    process.env.JWT_SECRET,
    { expiresIn: "30d" }
  );

  res.cookie("jwt", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV !== "development",
    sameSite: "strict",
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });

  return token;
};



export { generateToken, generateAdminToken };

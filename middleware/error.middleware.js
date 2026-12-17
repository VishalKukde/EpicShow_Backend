const errorHandler = (err, req, res, next) => {
  console.error(err);

  if (res.headersSent) return next(err);

  // Database errors the caller can act on, without their internal wording.
  if (err.code === 11000) {
    return res.status(409).json({ message: "That record already exists." });
  }
  if (err.name === "ValidationError") {
    return res.status(400).json({ message: err.message });
  }
  if (err.name === "CastError") {
    return res.status(400).json({ message: `Invalid value for ${err.path}` });
  }

  const status = err.statusCode || err.status || 500;

  // 4xx messages are written for the caller; anything else may leak internals.
  res.status(status).json({
    message: status < 500 && err.message ? err.message : "Server error",
  });
};

export default errorHandler;

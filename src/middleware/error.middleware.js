export function errorHandler(err, req, res, next) {
  if (err.code === '23505') {
    const code = err.constraint === 'uq_one_pending_change_per_job' ? 'CHANGE_PENDING' : 'INVALID_STATE';
    return res.status(409).json({
      success: false,
      error: {
        code,
        message: 'A conflicting active record already exists.',
      },
    });
  }

  if (err.code === '22P02') {
    return res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid identifier or input syntax.',
      },
    });
  }

  const statusCode = err.statusCode || 500;
  const code = err.code || 'INTERNAL_SERVER_ERROR';
  const message = statusCode === 500 ? 'Internal server error.' : err.message;

  if (statusCode === 500) {
    console.error(err);
  }

  res.status(statusCode).json({
    success: false,
    error: { code, message },
  });
}

export default errorHandler;
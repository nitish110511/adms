import { NextFunction, Request, Response } from "express";
import Layer from "express/lib/router/layer.js";

// Express 4 ignores the promise an async handler returns. When it rejected -
// PostgreSQL restarting while someone had an admin page open was enough - Node
// stopped the whole process, and every device lost its server until someone
// started it again.
//
// This is Express's own Layer.handle_request with one addition: a rejection
// goes to next(), so the error handler answers the request. Express 5 does the
// same by itself; delete this file when moving to it.
Layer.prototype.handle_request = function (req: Request, res: Response, next: NextFunction) {
  // An error handler (4 arguments) doesn't take part in normal requests.
  if (this.handle.length > 3) return next();
  try {
    const result: unknown = this.handle(req, res, next);
    if (result instanceof Promise) result.catch((err) => next(err ?? new Error("Rejected without a reason")));
  } catch (err) {
    next(err);
  }
};

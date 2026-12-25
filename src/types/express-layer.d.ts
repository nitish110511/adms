// Not part of Express's public types. Used by src/utils/asyncErrors.ts.
declare module "express/lib/router/layer.js" {
  import { NextFunction, Request, RequestHandler, Response } from "express";

  const Layer: {
    prototype: {
      handle: RequestHandler;
      handle_request(req: Request, res: Response, next: NextFunction): void;
    };
  };
  export default Layer;
}

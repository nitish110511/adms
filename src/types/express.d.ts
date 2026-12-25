import "express";
import type { AdminRole } from "@prisma/client";

declare global {
  namespace Express {
    interface Request {
      adminUser?: {
        id: string;
        email: string;
        role: AdminRole;
        companyId: string | null;
      };
    }
  }
}

export {};

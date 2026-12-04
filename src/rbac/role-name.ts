import { z } from "zod";

export const RoleNameSchema = z
  .string()
  .max(40)
  .regex(/^[a-z][a-z0-9-]*$/);

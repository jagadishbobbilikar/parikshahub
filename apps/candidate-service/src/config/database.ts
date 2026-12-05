
import "dotenv/config";

import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaClient } from "../generated/prisma/client";

// Read the PostgreSQL connection string
const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL is not defined");
}

// Create a PostgreSQL connection pool
const pool = new Pool({
  connectionString,
});

// Connect Prisma using the PostgreSQL adapter
const adapter = new PrismaPg(pool);

// Export one shared Prisma Client instance
export const prisma = new PrismaClient({ adapter });

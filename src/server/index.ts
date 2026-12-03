import dotenv from "dotenv";
import path from "node:path";
import { createApp } from "./app.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

const PORT = 3001;
const app = createApp();

app.listen(PORT, () => {
  console.log(`SolTail Sizer API proxy listening on http://localhost:${PORT}`);
});

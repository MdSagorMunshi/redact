import { createRoot } from "react-dom/client";
import App from "./App";

const container = document.getElementById("root");
if (!container) {
  throw new Error("REDACT: #root mount node is missing from index.html");
}

createRoot(container).render(<App />);

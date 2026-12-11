import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./studio.css";
import App from "./App";
import "./perf";

createRoot(document.getElementById("root")!).render(<App />);

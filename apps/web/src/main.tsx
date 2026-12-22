import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

const container = document.getElementById("root");
if (!container) throw new Error("Missing #root element");

// No StrictMode: it would mount twice and download the 155 MB model twice in development.
createRoot(container).render(<App />);

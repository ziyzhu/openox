import { createRoot } from "react-dom/client";
import { WebBrowserView } from "../../Client/UI/WebBrowserView";
import type { BrowserBridge } from "../Shared/browser";
import "./styles/app.css";

declare global { interface Window { oxBrowser: BrowserBridge } }

const dark = matchMedia("(prefers-color-scheme: dark)");
const paint = () => { document.documentElement.dataset.theme = dark.matches ? "dark" : "light"; };
dark.addEventListener("change", paint);
paint();

createRoot(document.getElementById("root")!).render(<WebBrowserView bridge={window.oxBrowser} />);

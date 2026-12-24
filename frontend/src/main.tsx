import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.tsx";

try {
  const saved = localStorage.getItem("sona-theme");
  const isAlabaster = saved === "alabaster";
  document.documentElement.dataset.theme = isAlabaster ? "alabaster" : "carbon";
  document.documentElement.classList.toggle("dark", !isAlabaster);
  document.documentElement.dataset.material =
    localStorage.getItem("sona-material") === "solid" ? "solid" : "kinetic";
} catch {
  document.documentElement.dataset.theme = "carbon";
  document.documentElement.classList.add("dark");
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

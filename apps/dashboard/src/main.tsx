import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { AuthProvider } from "./auth/AuthContext";
import { App } from "./App";
import { Toaster } from "./ui/Toast";
import "./index.css";

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("#root element missing from index.html");

createRoot(rootEl).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <App />
        {/* Mounted once at the app root so toast(...) calls from any page
            actually render — previously only ComponentsShowcasePage mounted
            its own Toaster, so every other page's toast.success/error calls
            were silently no-ops. Purely additive: doesn't touch routes,
            sidebar, topbar or auth. */}
        <Toaster />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);

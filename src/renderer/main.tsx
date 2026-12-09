import React from "react";
import { createRoot } from "react-dom/client";
import { StartupApp } from "./StartupApp";
import { createDesktopRootBindings } from "./desktop-api";
import { beginCheckpointObservation } from "./checkpoint-observation";
import "./styles.css";
const host = createDesktopRootBindings(window.folio, beginCheckpointObservation);
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <StartupApp host={host} />
  </React.StrictMode>,
);

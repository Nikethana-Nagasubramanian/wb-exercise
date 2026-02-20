import { useEffect, useRef, useState, useMemo } from "react";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import booleanPointInPolygon from "@turf/boolean-point-in-polygon";
import { point as turfPoint } from "@turf/helpers";

/** Shape of a single hazard entry from hazards.json */
interface Hazard {
  id: string;
  type: string;
  severity: string;
  risk_score: number;
  description: string;
  affected_assets: string[];
  zone: string;
  coordinates: [number, number];
}

/** Minimal shape for a substation feature we store in state */
interface SubstationFeature {
  type: "Feature";
  id?: string | number;
  properties: Record<string, any>;
  geometry: { type: "Point"; coordinates: [number, number] };
}

/** Minimal shape for a county feature we store in state */
interface CountyFeature {
  type: "Feature";
  properties: Record<string, any>;
  geometry: any;
}

// Defines how substations should look in the default mode.
const SUBSTATION_DEFAULT = {
  radius: 5,
  color: "#7720f1",
  opacity: 0.75,
  glowRadius: 16,
  glowColor: "#ac4ae1",
  glowOpacity: 0.18,
  glowBlur: 0.8,
  strokeColor: "#FFFFFF",
  strokeWidth: 2,
  strokeOpacity: 0.9,
};

export default function MapView() {
  const mapContainer = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);

  const [missingMapboxToken, setMissingMapboxToken] = useState(false);

  // ----- Data loaded from files -----
  const [hazards, setHazards] = useState<Hazard[]>([]);
  const [substationsData, setSubstationsData] = useState<SubstationFeature[]>([]);
  const [countiesData, setCountiesData] = useState<CountyFeature[]>([]);

  // ----- Selection state -----
  const [selectedCountyName, setSelectedCountyName] = useState<string | null>(null);
  const [expandedSubstationIds, setExpandedSubstationIds] = useState<string[]>([]);
  const [highlightedSubstationId, setHighlightedSubstationId] = useState<string | null>(null);

  // ----- UI toggles -----
  const [showSubstations, setShowSubstations] = useState(true);
  const [riskView, setRiskView] = useState(false);
  const [showCounties, setShowCounties] = useState(true);
  const [isPanelCollapsed, setIsPanelCollapsed] = useState(false);

  /** Load hazards data once on mount */
  useEffect(() => {
    fetch("/data/hazards.json")
      .then((res) => res.json())
      .then((data: Hazard[]) => setHazards(data))
      .catch((err) => console.error("Failed to load hazards.json", err));
  }, []);

  /**
   * If substations are hidden, hide riskView, because it only affects the styling of substations.
   */
  useEffect(() => {
    if (!showSubstations && riskView) {
      setRiskView(false);
    }
  }, [showSubstations, riskView]);

  // Ref to hold the ResizeObserver instance
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  /**
   * Consolidate Map initialization and resizing
   */
  useEffect(() => {
    const token = import.meta.env.VITE_MAPBOX_TOKEN as string | undefined;

    if (!token || token.trim().length === 0) {
      setMissingMapboxToken(true);
      return;
    }

    if (!mapContainer.current || mapRef.current) return;

    mapboxgl.accessToken = token;
    const map = new mapboxgl.Map({
      container: mapContainer.current,
      style: "mapbox://styles/mapbox/light-v11",
      center: [-122.2, 37.7],
      zoom: 9,
      trackResize: false // We use our own ResizeObserver for flex transitions
    });

    // Set ref immediately to prevent race conditions during StrictMode/concurrent renders
    mapRef.current = map;

    map.addControl(new mapboxgl.NavigationControl(), "top-right");

    map.on("load", async () => {
      try {
        const [countiesRes, substationsRes, linesRes] = await Promise.all([
          fetch("/data/counties.geojson"),
          fetch("/data/substations.geojson"),
          fetch("/data/transmission_lines.geojson"),
        ]);

        const counties = await countiesRes.json();
        const substations = await substationsRes.json();
        const lines = await linesRes.json();

        setCountiesData(counties.features ?? []);
        setSubstationsData(substations.features ?? []);

        const bbox = getGeoJSONBBox(counties) ?? getGeoJSONBBox(substations);
        if (bbox) map.fitBounds(bbox, { padding: 60, duration: 600 });

        // Add Sources and Layers
        map.addSource("counties", { type: "geojson", data: counties });
        map.addLayer({
          id: "counties-fill",
          type: "fill",
          source: "counties",
          paint: { "fill-color": "#401370", "fill-opacity": 0.06 },
        });
        map.addLayer({
          id: "counties-outline",
          type: "line",
          source: "counties",
          paint: { "line-color": "#7720f1", "line-width": 1.5, "line-opacity": 0.75 },
        });

        map.addSource("transmission-lines", { type: "geojson", data: lines });
        map.addLayer({
          id: "transmission-lines",
          type: "line",
          source: "transmission-lines",
          layout: { "line-join": "round", "line-cap": "round" },
          paint: { "line-color": "#ff4d00", "line-width": 1.0, "line-opacity": 0.75 },
        });

        map.addSource("substations", { type: "geojson", data: substations });
        map.addLayer({
          id: "substations-glow",
          type: "circle",
          source: "substations",
          paint: {
            "circle-radius": SUBSTATION_DEFAULT.glowRadius,
            "circle-color": SUBSTATION_DEFAULT.glowColor,
            "circle-blur": SUBSTATION_DEFAULT.glowBlur,
            "circle-opacity": SUBSTATION_DEFAULT.glowOpacity,
          },
        });
        map.addLayer({
          id: "substations-points",
          type: "circle",
          source: "substations",
          paint: {
            "circle-radius": SUBSTATION_DEFAULT.radius,
            "circle-color": SUBSTATION_DEFAULT.color,
            "circle-opacity": SUBSTATION_DEFAULT.opacity,
            "circle-stroke-color": SUBSTATION_DEFAULT.strokeColor,
            "circle-stroke-width": SUBSTATION_DEFAULT.strokeWidth,
            "circle-stroke-opacity": SUBSTATION_DEFAULT.strokeOpacity,
          },
        });

        // Event Listeners
        map.on("click", "counties-fill", (e) => {
          const f = e.features?.[0];
          const props = (f?.properties as any) ?? {};
          const name = props.county ?? props.name ?? props.NAME ?? props.county_name ?? null;
          setSelectedCountyName(name);
          setExpandedSubstationIds([]);
          setHighlightedSubstationId(null);
        });

        map.on("click", "substations-points", (e) => {
          const f = e.features?.[0];
          if (!f) return;
          const props = (f.properties as any) ?? {};
          const coords = (f.geometry as any)?.coordinates as [number, number] | undefined;
          const assetId = props.asset_id as string | undefined;

          if (assetId) {
            setExpandedSubstationIds((prev) => prev.includes(assetId) ? prev : [...prev, assetId]);
            setHighlightedSubstationId(assetId);
          }

          if (coords) {
            const pt = turfPoint(coords);
            let countyName: string | null = null;
            for (const county of counties.features) {
              if (booleanPointInPolygon(pt, county as any)) {
                const cp = (county as any).properties ?? {};
                countyName = cp.county ?? cp.name ?? cp.NAME ?? cp.county_name ?? null;
                break;
              }
            }
            setSelectedCountyName(countyName);
          }
        });

        map.on("mouseenter", "counties-fill", () => (map.getCanvas().style.cursor = "pointer"));
        map.on("mouseleave", "counties-fill", () => (map.getCanvas().style.cursor = ""));
        map.on("mouseenter", "substations-points", () => (map.getCanvas().style.cursor = "pointer"));
        map.on("mouseleave", "substations-points", () => (map.getCanvas().style.cursor = ""));

      } catch (err) {
        console.error("Failed to load map data", err);
      }
    });

    const observer = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        if (mapRef.current) {
          mapRef.current.resize();
        }
      });
    });
    observer.observe(mapContainer.current);
    resizeObserverRef.current = observer;

    return () => {
      if (resizeObserverRef.current) {
        resizeObserverRef.current.disconnect();
        resizeObserverRef.current = null;
      }
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, []);

  /**
   * Derive the list of all substations in the selected county.
   * Sorted by criticality descending (highest first).
   */
  const countySubstations = useMemo(() => {
    if (!selectedCountyName || countiesData.length === 0 || substationsData.length === 0) return [];

    // Find the county feature
    const countyFeature = countiesData.find((c) => {
      const p = c.properties;
      const name = p.county ?? p.name ?? p.NAME ?? p.county_name ?? null;
      return name === selectedCountyName;
    });

    if (!countyFeature) return [];

    // Filter substations that are inside this county
    const insideCounty = substationsData.filter((sub) => {
      const coords = sub.geometry.coordinates;
      const pt = turfPoint(coords);
      return booleanPointInPolygon(pt, countyFeature as any);
    });

    // List all substations inside this county
    const finalSubstations = [...insideCounty];

    // Sort by criticality descending
    return finalSubstations.sort(
      (a: any, b: any) => (Number(b.properties.criticality) || 0) - (Number(a.properties.criticality) || 0)
    );
  }, [selectedCountyName, countiesData, substationsData]);

  /**
   * Effect to update map layers/paint properties when toggles or selections change.
   * Separate from initialization to avoid full reloads.
   */
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.isStyleLoaded()) return;

    const subMain = "substations-points";
    const subGlow = "substations-glow";
    const countyFill = "counties-fill";
    const countyOutline = "counties-outline";

    // Toggle layer visibility
    if (map.getLayer(countyFill)) map.setLayoutProperty(countyFill, "visibility", showCounties ? "visible" : "none");
    if (map.getLayer(countyOutline)) map.setLayoutProperty(countyOutline, "visibility", showCounties ? "visible" : "none");

    if (map.getLayer(subMain)) {
      map.setLayoutProperty(subMain, "visibility", showSubstations ? "visible" : "none");
      map.setLayoutProperty(subGlow, "visibility", showSubstations ? "visible" : "none");

      const baseRadius = riskView
        ? ["interpolate", ["linear"], ["coalesce", ["to-number", ["get", "criticality"]], 1], 1, 6, 5, 12]
        : SUBSTATION_DEFAULT.radius;

      const baseColor = riskView
        ? ["interpolate", ["linear"], ["coalesce", ["to-number", ["get", "criticality"]], 1], 1, "#5DADE2", 3, "#BB8FCE", 5, "#E74C3C"]
        : SUBSTATION_DEFAULT.color;

      const highlightColor = riskView
        ? ["interpolate", ["linear"], ["coalesce", ["to-number", ["get", "criticality"]], 1], 1, "#2E86C1", 3, "#884EA0", 5, "#B03A2E"]
        : "#4c149b";

      const highlightExpr = ["==", ["get", "asset_id"], highlightedSubstationId ?? ""];

      map.setPaintProperty(subMain, "circle-radius", ["case", highlightExpr, ["*", 2, baseRadius as any], baseRadius as any]);
      map.setPaintProperty(subMain, "circle-color", ["case", highlightExpr, highlightColor as any, baseColor as any]);

      if (riskView) {
        map.setPaintProperty(subMain, "circle-opacity", 0.85);
        map.setPaintProperty(subGlow, "circle-radius", ["interpolate", ["linear"], ["coalesce", ["to-number", ["get", "criticality"]], 1], 1, 12, 5, 22]);
        map.setPaintProperty(subGlow, "circle-opacity", 0.25);
      } else {
        map.setPaintProperty(subMain, "circle-opacity", SUBSTATION_DEFAULT.opacity);
        map.setPaintProperty(subGlow, "circle-radius", SUBSTATION_DEFAULT.glowRadius);
        map.setPaintProperty(subGlow, "circle-opacity", SUBSTATION_DEFAULT.glowOpacity);
      }
    }

    // County Selection Highlighting
    if (map.getLayer(countyOutline)) {
      const countyNameProp = ["coalesce", ["get", "county"], ["get", "name"], ["get", "NAME"], ["get", "county_name"], ""];
      const isCountySelected = ["==", countyNameProp, selectedCountyName ?? ""];
      map.setPaintProperty(countyOutline, "line-width", ["case", isCountySelected, 3, 1.5]);
      map.setPaintProperty(countyOutline, "line-color", ["case", isCountySelected, riskView ? "#333333" : "#4c149b", "#7720f1"]);
    }
  }, [showSubstations, riskView, showCounties, highlightedSubstationId, selectedCountyName]);

  // ---- Render ----

  if (missingMapboxToken) {
    return (
      <div
        style={{
          display: "flex",
          width: "100vw",
          height: "100vh",
          justifyContent: "center",
          alignItems: "center",
          padding: 24,
          fontFamily: "Helvetica, Arial, sans-serif",
          background: "#fafafa",
        }}
      >
        <div
          style={{
            maxWidth: 520,
            width: "100%",
            background: "white",
            border: "1px solid #eee",
            borderRadius: 14,
            padding: 18,
            boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
          }}
        >
          <div style={{ fontWeight: 800, fontSize: 16, marginBottom: 6 }}>Mapbox token required</div>
          <div style={{ color: "#555", fontSize: 13, lineHeight: 1.45 }}>
            This app needs a Mapbox access token to render the map. Please add a token to{" "}
            <span style={{ fontFamily: "Helvetica, Arial, sans-serif" }}>.env.local</span> and
            restart the dev server (or reload the Codespace).
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", width: "100vw", height: "100vh", position: "relative", overflow: "hidden", margin: 0, padding: 0, backgroundColor: "#fff" }}>
      {/* Map container */}
      <div
        ref={mapContainer}
        style={{
          flex: 1,
          minWidth: 0,
          height: "100%",
          position: "relative",
          willChange: "width"
        }}
      />

      {/* Info panel (Sidebar style) */}
      <div
        style={{
          width: isPanelCollapsed ? "50px" : "320px",
          borderLeft: "1px solid #e5e7eb",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          backgroundColor: "#ffffff",
          transition: "width 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
          position: "relative",
        }}
      >
        {/* Panel header or Collapse/Expand toggle */}
        <div
          style={{
            padding: isPanelCollapsed ? "24px 0" : "24px 20px 16px 20px",
            display: "flex",
            flexDirection: isPanelCollapsed ? "column" : "row",
            alignItems: "center",
            justifyContent: isPanelCollapsed ? "center" : "flex-start",
            gap: isPanelCollapsed ? 0 : 12,
            height: 64,
            width: "100%",
          }}
        >
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              setIsPanelCollapsed(!isPanelCollapsed);
            }}
            style={{
              background: "transparent",
              border: "none",
              cursor: "pointer",
              fontSize: 20,
              color: "#6b7280",
              padding: "4px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: isPanelCollapsed ? "50px" : "auto",
            }}
            title={isPanelCollapsed ? "Expand panel" : "Collapse panel"}
          >
            {isPanelCollapsed ? "‹" : "›"}
          </button>

          {!isPanelCollapsed && (
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div style={{ fontSize: 18, fontWeight: 700, color: "#111827", letterSpacing: "-0.01em" }}>Grid Monitor</div>
            </div>
          )}
        </div>

        {/* Panel Content - Hidden via display to maintain DOM structure */}
        <div style={{
          display: isPanelCollapsed ? "none" : "flex",
          flexDirection: "column",
          flex: 1,
          overflow: "hidden",
          width: "320px"
        }}>
          <div style={{ flex: 1, overflowY: "auto", padding: "0 12px 24px 12px" }}>
            {/* Layer toggles section */}
            <div style={{ marginBottom: 24 }}>
              <div style={{ padding: "0 8px", fontSize: 18, fontWeight: 700, color: "#111827", letterSpacing: "-0.01em", marginBottom: 12 }}>
                Configure Layers
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <LayerToggleItem label="Counties" checked={showCounties} onChange={setShowCounties} icon="⬚" />
                <LayerToggleItem label="Substations" checked={showSubstations} onChange={setShowSubstations} icon="•" />
                {showSubstations && (
                  <LayerToggleItem label="Risk View" checked={riskView} onChange={setRiskView} icon="◌" subtitle="Color by criticality" />
                )}
              </div>
            </div>

            {/* Selection section */}
            <div>
              <div style={{ padding: "0 8px", fontSize: 18, fontWeight: 700, color: "#111827", letterSpacing: "-0.01em", marginBottom: 16 }}>
                County Name
              </div>

              {!selectedCountyName ? (
                <div style={{ padding: "12px 16px", background: "#f9fafb", borderRadius: 8, border: "1px dashed #e5e7eb", color: "#6b7280", fontSize: 12, textAlign: "center", margin: "0 8px" }}>
                  Select a county or substation on the map
                </div>
              ) : (
                <div style={{ padding: "0 8px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", background: "#f3f4f6", borderRadius: 8, marginBottom: 16 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: "#111827" }}>{selectedCountyName}</div>
                  </div>

                  {countySubstations.length === 0 ? (
                    <div style={{ color: "#9ca3af", fontSize: 12, textAlign: "center", padding: "20px 0" }}>No assets found in this area.</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ fontSize: 14, fontWeight: 700, color: "#111827", marginBottom: 12, display: "flex", justifyContent: "flex-start", gap: 8, alignItems: "center" }}>
                        <span>Substations</span>
                        <span style={{ fontSize: 14, background: "#7720f115", color: "#7720f1", padding: "2px 8px", borderRadius: 6, fontWeight: 700 }}>{countySubstations.length}</span>
                      </div>
                      {countySubstations.map((sub) => {
                        const assetId = sub.properties.asset_id as string;
                        const isExpanded = expandedSubstationIds.includes(assetId);
                        const isHighlighted = highlightedSubstationId === assetId;
                        const subHazards = hazards.filter((h) => h.affected_assets.includes(assetId));

                        return (
                          <SubstationAccordionCard
                            key={assetId}
                            properties={sub.properties}
                            hazards={subHazards}
                            isExpanded={isExpanded}
                            isHighlighted={isHighlighted}
                            onToggle={() => {
                              const becomingExpanded = !isExpanded;
                              setExpandedSubstationIds((prev) =>
                                isExpanded ? prev.filter((id) => id !== assetId) : [...prev, assetId]
                              );
                              if (becomingExpanded) {
                                setHighlightedSubstationId(assetId);
                              } else if (highlightedSubstationId === assetId) {
                                setHighlightedSubstationId(null);
                              }
                            }}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Helper component for layer toggles to keep main component clean
 */
function LayerToggleItem({ label, checked, onChange, icon, subtitle }: { label: string, checked: boolean, onChange: (v: boolean) => void, icon: string, subtitle?: string }) {
  return (
    <div
      onClick={() => onChange(!checked)}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "8px 12px",
        borderRadius: 8,
        cursor: "pointer",
        transition: "background 0.2s",
        backgroundColor: checked ? "#f3f4f6" : "transparent",
        color: checked ? "#111827" : "#4b5563"
      }}
    >
      <div style={{
        width: 20, height: 20, display: "flex", alignItems: "center", justifyContent: "center",
        fontSize: 14, color: checked ? "#7720f1" : "#9ca3af"
      }}>
        {icon}
      </div>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 13, fontWeight: checked ? 600 : 500 }}>{label}</div>
        {subtitle && <div style={{ fontSize: 10, color: "#9ca3af" }}>{subtitle}</div>}
      </div>
      <div style={{
        width: 16, height: 16, border: "1.5px solid #d1d5db", borderRadius: 4,
        display: "flex", alignItems: "center", justifyContent: "center",
        backgroundColor: checked ? "#7720f1" : "transparent",
        borderColor: checked ? "#7720f1" : "#d1d5db",
        transition: "all 0.1s"
      }}>
        {checked && (
          <svg width="10" height="8" viewBox="0 0 10 8" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M1 4.5L3.5 7L9 1" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </div>
    </div>
  )
}

// ============================================================
// Sub-components
// ============================================================

/**
 * Accordion card for a single substation inside the county list.
 */
function SubstationAccordionCard({
  properties,
  hazards,
  isExpanded,
  isHighlighted,
  onToggle,
}: {
  properties: Record<string, any>;
  hazards: Hazard[];
  isExpanded: boolean;
  isHighlighted: boolean;
  onToggle: () => void;
}) {
  const name = properties.name ?? "Unnamed Substation";
  const criticality = Number(properties.criticality ?? 0);
  const firstHazard = hazards[0];
  const extraCount = hazards.length - 1;

  return (
    <div
      style={{
        background: isHighlighted ? "#f9fafb" : "#ffffff",
        border: isHighlighted ? "1px solid #f3f4f6" : "1px solid #f9fafb",
        borderRadius: 8,
        overflow: "hidden",
        transition: "all 0.2s cubic-bezier(0.4, 0, 0.2, 1)",
        position: "relative",
      }}
    >
      {/* Active indicator side bar */}
      {isHighlighted && (
        <div style={{ position: "absolute", left: 0, top: 4, bottom: 4, width: 3, backgroundColor: "#7720f1", borderRadius: "0 4px 4px 0" }} />
      )}

      {/* Collapsed header — always visible */}
      <button
        onClick={onToggle}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          width: "100%",
          padding: "12px 14px",
          background: "transparent",
          border: "none",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", flex: 1, minWidth: 0, flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, width: "100%" }}>
            <div
              style={{
                fontWeight: 600,
                fontSize: 13,
                color: isHighlighted ? "#111827" : "#374151",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                maxWidth: "200px",
                letterSpacing: "-0.01em",
              }}
            >
              {name}
            </div>
            <CriticalityBadge value={criticality} compact />
          </div>

          {firstHazard && (
            <div style={{ fontSize: 13, color: "#6b7280", display: "flex", alignItems: "center", gap: 4 }}>
              <span style={{ color: "#9ca3af" }}>⚠</span>
              <span>{firstHazard.type}</span>
              {extraCount > 0 && <span style={{ color: "#9ca3af" }}>+ {extraCount} more</span>}
            </div>
          )}
        </div>

        {/* Expand/collapse caret icon */}
        <div
          style={{
            fontSize: 18,
            color: "#6b7280",
            transition: "transform 0.2s",
            transform: isExpanded ? "rotate(180deg)" : "rotate(0deg)",
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          ⌄
        </div>
      </button>

      {/* Expanded details */}
      {isExpanded && (
        <div style={{ padding: "0 14px 14px 14px" }}>
          {/* Detail rows */}
          <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "10px 0", borderTop: "1px solid #f3f4f6" }}>
            <DetailRow label="Asset ID" value={properties.asset_id ?? "—"} />
            <DetailRow label="Operator Zone" value={properties.operator_zone ?? "—"} />
            <DetailRow label="Type" value={properties.asset_type ?? "—"} />
          </div>

          {/* Hazards section */}
          {hazards.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: 8 }}>
                Active Hazards
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {hazards.map((h) => (
                  <HazardCard key={h.id} hazard={h} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Renders a label on the left and a value on the right.
 */
function DetailRow({ label, value }: { label: string; value: any }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12 }}>
      <div style={{ fontSize: 11, color: "#6b7280", flexShrink: 0, fontWeight: 500 }}>{label}</div>
      <div style={{ fontSize: 11, fontWeight: 600, textAlign: "right", color: "#111827", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {value}
      </div>
    </div>
  );
}

/**
 * Renders a pill badge for criticality (1–5).
 * Supports a compact mode for the collapsed accordion row.
 */
function CriticalityBadge({ value, compact }: { value: number; compact?: boolean }) {
  const v = Number.isFinite(value) ? Math.max(1, Math.min(5, value)) : 1;

  const bg =
    v >= 5 ? "#fee2e2" :
      v === 4 ? "#ffedd5" :
        v === 3 ? "#fef9c3" :
          v === 2 ? "#ecfccb" :
            "#f0fdf4";

  const color =
    v >= 5 ? "#991b1b" :
      v === 4 ? "#9a3412" :
        v === 3 ? "#854d0e" :
          v === 2 ? "#3f6212" :
            "#166534";

  return (
    <div
      style={{
        padding: compact ? "2px 6px" : "4px 8px",
        borderRadius: 4,
        background: bg,
        color: color,
        fontSize: 10,
        fontWeight: 600,
        letterSpacing: "0.02em",
        whiteSpace: "nowrap",
        flexShrink: 0,
        border: `1px solid ${color}20`
      }}
      title="Criticality (1–5)"
    >
      {compact ? `Crit ${v}` : `Criticality ${v}`}
    </div>
  );
}

/**
 * Renders a compact card for a single hazard.
 */
function HazardCard({ hazard }: { hazard: Hazard }) {
  return (
    <div
      style={{
        background: "#ffffff",
        border: "1px solid #f3f4f6",
        borderRadius: 6,
        padding: 10,
        boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 4 }}>
        <div style={{ fontWeight: 600, fontSize: 13, color: "#111827" }}>{hazard.type}</div>
        <SeverityBadge severity={hazard.severity} />
      </div>
      <div style={{ fontSize: 11, color: "#6b7280", lineHeight: 1.5, marginBottom: 6 }}>
        {hazard.description}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, borderTop: "1px solid #f9fafb", paddingTop: 4 }}>
        <div style={{ fontSize: 12, color: "#9ca3af", fontWeight: 500 }}>Risk Score</div>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#111827" }}>{hazard.risk_score}</div>
      </div>
    </div>
  );
}

/**
 * Renders a small pill badge for hazard severity.
 */
function SeverityBadge({ severity }: { severity: string }) {
  const s = severity.toLowerCase();
  const bg =
    s === "extreme" ? "#fee2e2" :
      s === "critical" ? "#ffedd5" :
        s === "high" ? "#fff7ed" :
          s === "moderate" ? "#fefce8" :
            "#f3f4f6";
  const color =
    s === "extreme" ? "#991b1b" :
      s === "critical" ? "#c2410c" :
        s === "high" ? "#ea580c" :
          s === "moderate" ? "#a16207" :
            "#4b5563";
  return (
    <div
      style={{
        padding: "2px 6px",
        borderRadius: 4,
        background: bg,
        color: color,
        fontSize: 9,
        fontWeight: 700,
        textTransform: "uppercase",
        letterSpacing: "0.03em",
        whiteSpace: "nowrap",
        border: `1px solid ${color}15`
      }}
    >
      {severity}
    </div>
  );
}

/**
 * Utility: Compute a bounding box for a GeoJSON FeatureCollection.
 */
function getGeoJSONBBox(geojson: any): mapboxgl.LngLatBoundsLike | null {
  const coords: Array<[number, number]> = [];

  const pushCoord = (c: any) => {
    if (Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number") {
      coords.push([c[0], c[1]]);
    } else if (Array.isArray(c)) {
      for (const item of c) pushCoord(item);
    }
  };

  const features = geojson?.features ?? [];
  for (const f of features) {
    pushCoord(f?.geometry?.coordinates);
  }
  if (!coords.length) return null;

  let minX = coords[0][0],
    minY = coords[0][1],
    maxX = coords[0][0],
    maxY = coords[0][1];

  for (const [x, y] of coords) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }

  return [minX, minY, maxX, maxY];
}

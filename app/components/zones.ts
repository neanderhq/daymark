import { zoneCity } from "../../server/timezone";
import type { Option } from "./ui";

// Names people look for: the city first, then its region. UTC is not in every browser's list.
const label = (zone: string) => {
  const [region, ...rest] = zone.split("/");
  return rest.length ? `${zoneCity(zone)} (${[region, ...rest.slice(0, -1)].join(", ").replaceAll("_", " ")})` : zone;
};
export const zones: Option[] = [...new Set([...Intl.supportedValuesOf("timeZone"), "UTC"])].map(value => ({ value, label: label(value) }))
  .sort((left, right) => left.label.localeCompare(right.label));

/** Keeps a saved zone that has another spelling in this browser. */
export const zonesWith = (value: string) => zones.some(zone => zone.value === value) ? zones : [{ value, label: label(value) }, ...zones.filter(zone => zone.label !== label(value))];

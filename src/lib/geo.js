const toRad = (d) => (d * Math.PI) / 180;

function distanceKm(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

// 20 km/h city speed, 1.3x because roads are not straight lines.
const travelSeconds = (a, b) => Math.round(((distanceKm(a, b) * 1.3) / 20) * 3600);

module.exports = { distanceKm, travelSeconds };

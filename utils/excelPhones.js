const { parsePhoneText } = require("./phone");

function optionalText(value, maxLength = 250) {
  const result = String(value ?? "").trim();
  return result ? result.slice(0, maxLength) : null;
}

// Columnas C (teléfono) y D (móvil) del Excel maestro: cada casilla puede traer
// una nota ("/ MADRE") o dos números. Se separa prefijo y número para poder
// enviar recordatorios; lo que no se reconoce queda como texto para revisar.
function legacyPhones(landlineValue, mobileValue) {
  const phones = [];
  const toReview = [];
  [[landlineValue, "Teléfono", "LANDLINE"], [mobileValue, "Móvil", "MOBILE"]].forEach(([value, label, kind]) => {
    const text = optionalText(value, 160);
    if (!text) return;
    const { numbers } = parsePhoneText(text);
    if (!numbers.length) {
      phones.push({ label, kind, rawValue: text, countryCode: "+34", phoneNumber: null, isCommunicationPhone: false });
      toReview.push({ column: label, value: text });
      return;
    }
    numbers.forEach((number, index) => {
      phones.push({
        label: index === 0 ? label : `${label} ${index + 1}`,
        kind,
        rawValue: text,
        countryCode: number.countryCode,
        phoneNumber: BigInt(number.phoneNumber),
        isCommunicationPhone: false,
      });
    });
  });
  const preferred =
    phones.find((phone) => phone.kind === "MOBILE" && phone.phoneNumber) ||
    phones.find((phone) => phone.phoneNumber) ||
    phones[0];
  if (preferred) preferred.isCommunicationPhone = true;
  return { phones, toReview };
}

// Texto para las columnas del Excel a partir de los teléfonos de TECA: el fijo va a
// "Teléfono 1" y el resto a "Móvil".
function phonesToExcelColumns(phones = []) {
  const text = (phone) =>
    phone.rawValue ||
    (phone.phoneNumber
      ? `${phone.countryCode && phone.countryCode !== "+34" ? `${phone.countryCode} ` : ""}${phone.phoneNumber}`
      : "");
  const unique = (values) => [...new Set(values.filter(Boolean))].join(" / ");
  return {
    telefono1: unique(phones.filter((phone) => phone.kind === "LANDLINE").map(text)) || null,
    movil: unique(phones.filter((phone) => phone.kind !== "LANDLINE").map(text)) || null,
  };
}

module.exports = { legacyPhones, phonesToExcelColumns };

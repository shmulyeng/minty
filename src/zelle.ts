// Parse the named payee from outgoing Zelle descriptions already stored by Minty.
const prefixes = ["ZELLE PAYMENT SENT TO", "ZELLE PAYMENT TO", "ZELLE TRANSFER TO", "ZELLE PMT TO", "ZELLE SENT TO", "ZELLE TO"];
const referenceMarkers = [" CONF#", " CONF #", " REF#", " REF #", " REFERENCE ", " TRACE#", " TRACE #", " ID#", " ID #"];

const description = (value: string) => {
  const spaced = "trim(replace(replace(replace(" + value + ", char(174), ''), char(9), ' '), char(160), ' '))";
  return "replace(replace(replace(" + spaced + ", '  ', ' '), '  ', ' '), '  ', ' ')";
};
const startsWith = prefixes.map(prefix => "WHEN upper(text) GLOB '" + prefix + "[ :]*' THEN ltrim(substr(text, " +
  (prefix.length + 1) + "), ' :')").join("\n");
const endOfName = referenceMarkers.map(marker =>
  `coalesce(nullif(instr(upper(payee), '${marker}'), 0), length(payee) + 1)`).join(",\n        ");

export function zelleRecipient(name: string, merchant: string, amount: string): string {
  return `CASE WHEN ${amount} > 0 AND (instr(upper(${name}), 'ZELLE') > 0 OR instr(upper(${merchant}), 'ZELLE') > 0) THEN (
    WITH descriptions(priority, text) AS (VALUES (1, ${description(name)}), (2, ${description(merchant)})),
         payees AS MATERIALIZED (SELECT priority, CASE ${startsWith} END AS payee FROM descriptions),
         without_ref AS MATERIALIZED (
           SELECT priority, trim(substr(payee, 1, min(${endOfName},
             CASE WHEN upper(payee) GLOB '* ON [0-9]*/*' THEN instr(upper(payee), ' ON ') ELSE length(payee) + 1 END
           ) - 1)) AS label FROM payees
         ), recipients AS (
           SELECT priority, CASE WHEN length(label) - length(rtrim(label, '0123456789')) >= 6
               AND rtrim(label, '0123456789') LIKE '% ' THEN rtrim(rtrim(label, '0123456789')) ELSE label END AS name
           FROM without_ref
         )
    SELECT name FROM recipients WHERE trim(name, '0123456789 -+#./()') <> '' ORDER BY priority LIMIT 1
  ) END`;
}

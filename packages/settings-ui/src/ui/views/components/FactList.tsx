/** Labelled values, one per row: label to the left, value to the right. */
export const FactList = ({ facts }: { facts: readonly { label: string; value: string }[] }) => (
  <dl class="pels-fact-list">
    {facts.map(({ label, value }, index) => (
      <div key={index} class="pels-fact-list__row">
        <dt>{label}</dt>
        <dd>{value}</dd>
      </div>
    ))}
  </dl>
);

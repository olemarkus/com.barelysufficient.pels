import { useEffect, useRef, useState } from 'preact/hooks';
import { MdFilledTextField, MdTextButton } from './materialWebJSX.tsx';

type SetupCandidate = { id: string; name: string; suggested: boolean };

const SetupRows = ({ devices, onOpen }: { devices: readonly SetupCandidate[]; onOpen: (id: string) => void }) => <>
  {devices.map(({ id, name }) => (
    <div class="device-setup-candidates__row" key={id}>
      <span>{name}</span>
      <MdTextButton type="button" aria-label={`Set up ${name}`} onClick={() => onOpen(id)}>Set up</MdTextButton>
    </div>
  ))}
</>;

/** The devices PELS asks the owner to set up. */
export const DeviceSetupCandidates = ({ devices, onOpen }: {
  devices: readonly SetupCandidate[];
  onOpen: (id: string) => void;
}) => (
  <section class="pels-surface-card device-setup-candidates" aria-labelledby="device-setup-candidates-title">
    <h3 class="pels-text-card-title" id="device-setup-candidates-title">Needs setup</h3>
    <SetupRows devices={devices.filter(({ suggested }) => suggested)} onOpen={onOpen} />
  </section>
);

/** Finds a device to set up by name, in "Missing a device?". */
export const DeviceSetupSearch = ({ devices, onOpen }: {
  devices: readonly SetupCandidate[];
  onOpen: (id: string) => void;
}) => {
  const [query, setQuery] = useState('');
  const openedId = useRef<string | null>(null);
  // A device set up from this search is on the list above: the search is done.
  useEffect(() => {
    if (openedId.current === null || devices.some(({ id }) => id === openedId.current)) return;
    openedId.current = null;
    setQuery('');
  }, [devices]);
  const search = query.trim().toLocaleLowerCase();
  const matches = search ? devices.filter(({ name }) => name.toLocaleLowerCase().includes(search)) : [];
  return (
    <div class="device-setup-search">
      <p class="pels-card-supporting">Search for a relay, switch, or other device by its name in Homey.</p>
      <MdFilledTextField label="Find another device" value={query}
        supporting-text="Devices in Homey that you can set up"
        onInput={(event: Event) => setQuery((event.currentTarget as HTMLInputElement).value)} />
      <SetupRows devices={matches} onOpen={(id) => { openedId.current = id; onOpen(id); }} />
      <p class="pels-card-supporting" role="status">
        {search && !matches.length ? 'No other device matches that name.' : null}
      </p>
    </div>
  );
};

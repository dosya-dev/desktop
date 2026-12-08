// People: the Personas page inside the Album shell (the first run until the
// Vault passphrase is set, then the people grid).
import { PersonasPage } from "@/pages/PersonasPage";

export function PeopleTab() {
  return (
    <div className="px-6 pt-6">
      <PersonasPage />
    </div>
  );
}

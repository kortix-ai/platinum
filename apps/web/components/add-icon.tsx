// The one "+" for every create/add button in the dashboard ("New sandbox", "Add member", "Add variable"…). A text
// "+" rendered thin and at whatever size the button's font gave it; this is Phosphor's Plus at a fixed 16px in the
// bold weight, so it reads the same in every button. Spacing from the label: shell.css `.dx-plus`.
// The ssr entry: it carries no React context, so it renders in server and client components alike.
import { Plus } from '@phosphor-icons/react/dist/ssr';

export function AddIcon() {
  return <Plus className="dx-plus" size={16} weight="bold" aria-hidden="true" />;
}

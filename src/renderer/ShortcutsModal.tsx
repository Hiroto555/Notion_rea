import { KEYBOARD_SHORTCUT_GROUPS } from "./shortcuts-catalog";

export function ShortcutsModal() {
  return (
    <div className="shortcuts-modal-body">
      {KEYBOARD_SHORTCUT_GROUPS.map((group) => (
        <section key={group.id} className="shortcut-group">
          <h4>{group.title}</h4>
          <ul>
            {group.items.map((item) => (
              <li key={item.label} className="shortcut-row">
                <span>{item.label}</span>
                <span className="shortcut-keys">
                  {item.keys.map((key, idx) => (
                    <kbd key={`${item.label}-${idx}`}>{key}</kbd>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

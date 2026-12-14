package ai.openox.ox.runtime.services.web

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive

/** The read-only page snapshot script behind ox.web.browser.snapshot, as iOS BrowserPageState. */
object BrowserPageState {
    fun script(selector: String?): String = "const selector = ${selector?.let { JsonPrimitive(it) } ?: JsonNull};\n$SNAPSHOT"

    private val SNAPSHOT = """
            const clip = (text, size) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, size);
            let scope = document.body;
            if (selector) {
              try { scope = document.querySelector(selector); } catch (error) { scope = null; }
            }
            const result = {
              scope: selector, scopeFound: !!scope, readyState: document.readyState, busy: false, headings: [], dialogs: [], messages: [],
              controls: [], embeddedFrames: [], truncated: false, coverage: 'Visible light-DOM elements in the selected scope; shadow roots and iframes are not included.',
            };
            if (!scope) return result;
            const visible = element => {
              if (!element.getClientRects().length) return false;
              const style = getComputedStyle(element);
              return style.visibility !== 'hidden' && style.display !== 'none';
            };
            const take = (query, limit, describe) => {
              const items = [];
              for (const element of scope.querySelectorAll(query)) {
                if (!visible(element)) continue;
                if (items.length >= limit) { result.truncated = true; break; }
                items.push(describe(element));
              }
              return items;
            };
            const roles = { a: 'link', button: 'button', select: 'combobox', textarea: 'textbox', summary: 'button' };
            const role = (element, tag) => element.getAttribute('role') || roles[tag]
              || (tag === 'input' ? (element.type === 'checkbox' || element.type === 'radio' ? element.type : /^(button|submit|reset)$/.test(element.type) ? 'button' : 'textbox') : 'generic');
            const label = (element, tag) => clip(element.getAttribute('aria-label') || (element.labels && element.labels[0] && element.labels[0].textContent)
              || element.getAttribute('placeholder') || element.getAttribute('title') || element.getAttribute('alt')
              || (tag === 'input' || tag === 'select' || tag === 'textarea' ? '' : element.textContent), 200);
            result.busy = !!scope.querySelector('[aria-busy="true"]');
            result.headings = take('h1,h2,h3,[role="heading"]', 40, element => clip(element.textContent, 200)).filter(Boolean);
            result.dialogs = take('dialog[open],[role="dialog"],[role="alertdialog"]', 10, element => {
              const heading = element.querySelector('h1,h2,h3');
              return { label: clip(element.getAttribute('aria-label') || (heading && heading.textContent), 200) };
            });
            result.messages = take('[role="alert"],[role="status"],[aria-live]', 20, element => clip(element.textContent, 300)).filter(Boolean);
            result.controls = take('a[href],button,input:not([type="hidden"]),select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[role="menuitem"],[role="combobox"],[role="switch"],[contenteditable="true"]', 150, element => {
              const tag = element.tagName.toLowerCase();
              const name = element.getAttribute('name');
              const control = {
                id: element.id ? element.id.slice(0, 256) : null, name: name ? name.slice(0, 256) : null, role: role(element, tag), label: label(element, tag),
                type: tag === 'input' ? element.type : tag, disabled: !!element.disabled || element.getAttribute('aria-disabled') === 'true',
                required: !!element.required || element.getAttribute('aria-required') === 'true', invalid: element.getAttribute('aria-invalid') === 'true',
              };
              if (tag === 'input' || tag === 'select' || tag === 'textarea') control.hasValue = !!element.value;
              if (element.type === 'checkbox' || element.type === 'radio' || element.hasAttribute('aria-checked')) control.checked = element.checked === true || element.getAttribute('aria-checked') === 'true';
              if (element.hasAttribute('aria-expanded')) control.expanded = element.getAttribute('aria-expanded') === 'true';
              if (element.hasAttribute('aria-selected')) control.selected = element.getAttribute('aria-selected') === 'true';
              return control;
            });
            result.embeddedFrames = take('iframe', 20, element => {
              let origin = null;
              try { origin = element.src ? new URL(element.src, location.href).origin : null; } catch (error) {}
              return { id: element.id || null, name: element.getAttribute('name'), title: element.title || '', origin };
            });
            return result;
        """.trimIndent()
}

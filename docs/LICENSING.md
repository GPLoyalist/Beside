# Licensing boundaries

Original standalone Beside source uses GPL-3.0-or-later. Firefox modifications
and patch-context recipe files use MPL-2.0; generated files retain their MPL
headers. Calling a Firefox service does not by itself copy that service's code.
Do not replace an upstream copyright/license notice with a Beside-only header.

The source checkout contains overlay recipes, not the complete Firefox or Node
source distributions. The pinned Firefox source is 157.0.1. Its LICENSE points
to toolkit/content/license.html, which contains component-specific notices;
preserve that file and the individual upstream notices in distributions.

MPL §3.3 permits a larger work under other terms while retaining MPL obligations.
Its secondary-license route is conditional: it is not permission to erase MPL
notices or automatically relicense every bundled dependency. Do not add Exhibit
B to existing upstream code. A binary release requires checking the exact shipped
component graph, including any incompatible-secondary-license notices, rather
than relying on a package-manager license field.

Before a binary release, assemble and retain the exact corresponding source,
Beside modifications, build/installation scripts and required notices for that
binary, and provide recipients a compliant source-delivery mechanism. Upstream
URLs alone are not a claim that GPL corresponding-source or MPL source-access
obligations have already been fulfilled. Build tools not shipped with the
application are distinguished from code actually included in it.

Project branding: branding/beside.png is offered under GPL-3.0-or-later
to the extent of the project's rights; see LICENSES/Beside-branding.txt.
This is a copyright grant, not an assertion of exclusive authorship or a
trademark license. Mozilla/Firefox and other third-party marks remain
subject to their respective rights.

Original Beside stylesheets are included under the project GPL grant.
Functional UI behavior, palette values and native system styling references
do not extend that grant to any third-party implementation or assets.

Primary license references:
* https://www.gnu.org/licenses/gpl-3.0.html
* https://www.mozilla.org/MPL/2.0/ (especially §§1.5, 3.1–3.4)
* https://www.mozilla.org/MPL/2.0/FAQ/

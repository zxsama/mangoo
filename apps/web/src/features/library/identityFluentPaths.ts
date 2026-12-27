/*!
 * MIT License
 * Copyright (c) 2020 Microsoft Corporation
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
// Bounded Fluent System Icons subset. Copyright (c) 2020 Microsoft Corporation.
// MIT License: see identityFluent.LICENSE.md. Do not fetch icons at runtime.
// Source commit: 9eb184e96268d3293462f9d9d19225b4c7b07774
// Upstream: assets/<source>/SVG/ic_fluent_<source>_24_{filled,regular}.svg
// Geometry is unmodified; source names are recorded in identityCatalog.ts.
export interface IdentityPath { readonly d: string; readonly fillRule?: "evenodd" | "nonzero" }
import { IDENTITY_FLUENT_PATHS_PART_1 } from "./identityFluentPathsPart1";
import { IDENTITY_FLUENT_PATHS_PART_2 } from "./identityFluentPathsPart2";
import { IDENTITY_FLUENT_PATHS_PART_3 } from "./identityFluentPathsPart3";

export interface IdentityPathPair {
  readonly filled: readonly IdentityPath[];
  readonly regular: readonly IdentityPath[];
}

export const IDENTITY_FLUENT_PATHS: Readonly<Record<string, IdentityPathPair>> = {
  ...IDENTITY_FLUENT_PATHS_PART_1,
  ...IDENTITY_FLUENT_PATHS_PART_2,
  ...IDENTITY_FLUENT_PATHS_PART_3
};

// Folder Open / SVG / ic_fluent_folder_open_24_filled.svg at the source commit above.
// Presentation state for the default folder; not a persisted picker key.
export const FOLDER_OPEN_FLUENT_PATHS: readonly IdentityPath[] = [
  {
    "d": "M5.25 3C3.45507 3 2 4.45507 2 6.25V15.1618L4.04451 11.6206C4.8037 10.3057 6.20674 9.49561 7.72512 9.49561L20 9.49561V8.75C20 6.95507 18.5449 5.5 16.75 5.5H11.5607L9.71967 3.65901C9.29771 3.23705 8.72542 3 8.12868 3H5.25ZM7.72512 10.9956L20.7445 10.9956C22.4765 10.9956 23.5591 12.8706 22.6931 14.3706L19.6569 19.6294C19.1657 20.4802 18.2578 21.0044 17.2753 21.0044H4.25594C2.52389 21.0044 1.44136 19.1294 2.30738 17.6294L5.34355 12.3706C5.83479 11.5198 6.74264 10.9956 7.72512 10.9956Z"
  }
];

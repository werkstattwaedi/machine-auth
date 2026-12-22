// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { AuthenticateBearer } from "../types";

/** No token is issued yet, so every caller is refused. */
export const authenticateBearer: AuthenticateBearer = async () => null;

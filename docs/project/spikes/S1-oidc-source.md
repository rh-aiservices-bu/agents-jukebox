# S1 — OIDC source

Status: open · gates: console session flow, gateway auth config

## Question

Which IdP issues the browser session and the gateway's OIDC config: the
OpenShift OAuth server (OAuthClient CR, no extra component) or a separate
IdP (Keycloak)?

## What must be satisfied

- The gateway's OIDC auth mode (issuer, client ID, audiences).
- The console's session flow (login, redirect, token lifetime).
- Room to add group→role mapping later without rework (ADR-005).

## Method

Read OpenShift OAuth docs (OAuthClient, `oc adm` identity provider setup);
read OpenShell access-control docs; if OpenShift OAuth cannot satisfy both,
document why and fall back to Keycloak.

## Success criteria

A decision with a working login flow: browser → console → gateway, all
authenticated, plus a written answer in this file.

## Findings

(to be filled after running)

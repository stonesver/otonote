/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    teamInputs?: {initial?: boolean; deferCards?: boolean; value?: unknown};
  }
}

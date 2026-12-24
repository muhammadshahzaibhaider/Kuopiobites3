/** Only show known messages on the public staff sign-in page. */
export function staffLoginError(code: string): string {
  switch (code) {
    case "auth.badCredentials":
      return "Wrong username or password.";
    case "auth.tooManyAttempts":
      return "Too many sign-in attempts. Please wait before trying again.";
    case "validation.failed":
      return "Check your username and password and try again.";
    default:
      return "We couldn’t complete sign-in. Please try again later.";
  }
}

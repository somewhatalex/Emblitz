function checkAccountResponse(response, text) {
    const wait = response.headers.get("Retry-After");

    if (response.status === 429) {
        throw new Error(wait ? `Too many attempts. Try again in ${wait} seconds.` : "Too many attempts. Please try again later.");
    }

    if (response.status === 503) {
        throw new Error(wait ? `The authentication server is busy. Try again in ${wait} seconds.` : "The authentication server is busy. Please try again later.");
    }

    // Allow registration field conflicts to be handled normally
    if (response.status === 409 && Array.isArray(text?.errors)) {
        return;
    }

    if (!response.ok || !text) {
        throw new Error("A server error occurred. Please try again later.");
    }
}

async function readFormResponse(response) {
    const text = await response.json().catch(() => null);

    checkAccountResponse(response, text);

    // Allow existing field validation errors
    if (Array.isArray(text.errors) && text.errors.length) {
        return text;
    }

    // Explicitly require confirmation of success
    if (!response.ok || text.ok !== true || text.error || text.errors) {
        throw new Error("Could not confirm the request. Please try again.");
    }

    return text;
}
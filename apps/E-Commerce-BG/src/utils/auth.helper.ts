import { ValidationError } from "../packages/error-handler";

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const validateRegistrationData = (
  data: any,
  userType: "user" | "seller"
): ValidationError | void => {
  const {
    name,
    email,
    password,
    phone_number,
    phone,
    mobileNumber,
    country,
    firstName,
    lastName,
  } = data;
  const resolvedName =
    typeof name === "string" && name.trim()
      ? name.trim()
      : `${String(firstName || "").trim()} ${String(lastName || "").trim()}`.trim();

  if (
    !resolvedName ||
    !email ||
    !password ||
    (userType === "user" && !(phone_number || phone || mobileNumber)) ||
    (userType === "seller" && (!phone_number || !country))
  ) {
    return new ValidationError("Missing required fields!");
  }

  if (!emailRegex.test(String(email).trim())) {
    return new ValidationError("Invalid email format!");
  }

  if (
    password.length < 7 ||
    !/[A-Z]/.test(password) ||
    !/[a-z]/.test(password) ||
    !/\d/.test(password) ||
    !/[^A-Za-z0-9\s]/.test(password)
  ) {
    return new ValidationError(
      "Password must contain 7+ characters, uppercase, lowercase, number, and a symbol."
    );
  }
};

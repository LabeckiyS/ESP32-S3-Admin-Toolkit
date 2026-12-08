#pragma once

enum class PhoneAccess { Deny, Resume, Enroll };

// Both the encrypted session and a stored key must exist before trusting an identity.
inline PhoneAccess checkPhone(bool secure, bool hasOwner, bool matchesOwner, bool displayedCode) {
  if (!secure) return PhoneAccess::Deny;
  if (hasOwner) return matchesOwner ? PhoneAccess::Resume : PhoneAccess::Deny;
  return displayedCode ? PhoneAccess::Enroll : PhoneAccess::Deny;
}

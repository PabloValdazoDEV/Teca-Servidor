const express = require("express");
const router = express.Router();
const authMiddleware = require("../middelwares/authMiddleware");
const prisma = require("../prisma/prisma");
const { DateTime } = require("luxon");
const {
  CustomerValidationError,
  normalizeCustomerInput,
} = require("../utils/customerValidation");
const preferredCommunications = require("../config/preferredCommunications");
const { logAccess } = require("../services/accessLog");

router.use(authMiddleware);

// El servidor solo guarda lo necesario para gestionar citas. El resto de datos
// personales vive en el Excel maestro del ordenador de la clínica.
const serverCustomerData = (customer) => ({
  fullName: customer.fullName,
  emailAddress: customer.emailAddress,
  preferredCommunication: customer.preferredCommunication,
});

const { requireRole } = authMiddleware;

router.post("/create", async (req, res) => {
  try {
    const enabledPreferredCommunications = new Set(
      preferredCommunications.getEnabledChannels()
    );
    const { customer, phones } = normalizeCustomerInput(req.body, {
      enabledPreferredCommunications,
      defaultPreferredCommunication: enabledPreferredCommunications.has("PHONE")
        ? "PHONE"
        : null,
    });
    // El auxiliar del ordenador del Excel lo añadirá como fila nueva (con su carpeta y
    // plantillas) y le asignará su número de fila.
    const createdCustomer = await prisma.customer.create({
      data: {
        ...serverCustomerData(customer),
        excelPending: true,
        ...(phones.length
          ? { phones: { createMany: { data: phones } } }
          : {}),
      },
    });

    return res.status(201).json({ customer: createdCustomer });
  } catch (error) {
    if (error instanceof CustomerValidationError) {
      return res.status(400).json({ message: error.message });
    }

    console.error(error);
    return res.status(500).json({ message: "Server error" });
  }
});

router.get("/all", async (req, res) => {
  const requestedPage = Number.parseInt(req.query.page, 10);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const offset = 10 * (page - 1);
  const rawSearch = typeof req.query.q === "string" ? req.query.q : req.query.name;
  const search = typeof rawSearch === "string" ? rawSearch.trim().slice(0, 100) : "";
  const normalizedSearch = search
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
  const digits = search.replace(/\D/g, "");

  try {
    let response;

    if (search) {
      const matches = await prisma.$queryRaw`
        SELECT DISTINCT
          customer."id",
          customer."fullName"
        FROM "Customer" customer
        LEFT JOIN "PhoneNumber" phone ON phone."customerId" = customer."id"
        WHERE (
            strpos(
                translate(lower(COALESCE(customer."fullName", '')), 'áéíóúüñ', 'aeiouun'),
                ${normalizedSearch}
              ) > 0
           OR strpos(lower(COALESCE(customer."emailAddress", '')), lower(${search})) > 0
           OR strpos(lower(COALESCE(phone."rawValue", '')), lower(${search})) > 0
           OR (
             ${digits.length >= 2}
             AND strpos(
               regexp_replace(
                 COALESCE(phone."rawValue", '') || COALESCE(phone."countryCode", '') || COALESCE(phone."phoneNumber"::text, ''),
                 '[^0-9]',
                 '',
                 'g'
               ),
               ${digits}
             ) > 0
           )
          )
        ORDER BY customer."fullName" ASC NULLS LAST
        LIMIT 10
        OFFSET ${offset}
      `;
      const orderedIds = matches.map((customer) => customer.id);
      const customers = orderedIds.length
        ? await prisma.customer.findMany({
            where: { id: { in: orderedIds } },
            include: { phones: true },
          })
        : [];
      const customersById = new Map(customers.map((customer) => [customer.id, customer]));
      response = orderedIds.map((id) => customersById.get(id)).filter(Boolean);
    } else {
      response = await prisma.customer.findMany({
        include: { phones: true },
        skip: offset,
        take: 10,
        orderBy: { fullName: "asc" },
      });
    }

    const sanitizedResponse = response.map((customer) => ({
      ...customer,
      phones: customer.phones.map((phone) => ({
        ...phone,
        phoneNumber: phone.phoneNumber?.toString() || null,
      })),
    }));

    res.json(sanitizedResponse);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.get("/search", async (req, res) => {
  const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
  if (query.length < 2) {
    return res.json({ customers: [] });
  }

  const normalizedQuery = query.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
  const digits = query.replace(/\D/g, "");
  const customerNumberMatch = query.match(/^id[-\s]?0*(\d+)$/i);
  const customerNumber = customerNumberMatch ? Number(customerNumberMatch[1]) : -1;

  try {
    const matches = await prisma.$queryRaw`
      SELECT DISTINCT
        customer."id",
        customer."fullName",
        customer."customerNumber"
      FROM "Customer" customer
      LEFT JOIN "PhoneNumber" phone ON phone."customerId" = customer."id"
      WHERE (
          strpos(
              translate(lower(COALESCE(customer."fullName", '')), 'áéíóúüñ', 'aeiouun'),
              ${normalizedQuery}
            ) > 0
         OR strpos(lower(COALESCE(phone."rawValue", '')), lower(${query})) > 0
         OR (
           ${digits.length >= 2}
           AND strpos(
             regexp_replace(
               COALESCE(phone."rawValue", '') || COALESCE(phone."countryCode", '') || COALESCE(phone."phoneNumber"::text, ''),
               '[^0-9]',
               '',
               'g'
             ),
             ${digits}
           ) > 0
         )
         OR (${customerNumber >= 0} AND customer."customerNumber" = ${customerNumber})
        )
      ORDER BY customer."fullName" ASC NULLS LAST
      LIMIT 12
    `;

    const customers = await prisma.customer.findMany({
      where: { id: { in: matches.map((customer) => customer.id) } },
      select: {
        id: true,
        customerNumber: true,
        fullName: true,
        phones: {
          select: {
            id: true,
            countryCode: true,
            phoneNumber: true,
            kind: true,
            label: true,
            rawValue: true,
            isCommunicationPhone: true,
          },
        },
      },
    });
    const customersById = new Map(customers.map((customer) => [customer.id, customer]));
    const orderedCustomers = matches
      .map((match) => customersById.get(match.id))
      .filter(Boolean)
      .map((customer) => ({
        ...customer,
        phones: customer.phones.map((phone) => ({
          ...phone,
          phoneNumber: phone.phoneNumber?.toString() || null,
        })),
      }));

    return res.json({ customers: orderedCustomers });
  } catch (error) {
    console.error("Customer search failed", error);
    return res.status(500).json({ message: "No se ha podido buscar pacientes" });
  }
});

router.get("/edit/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const response = await prisma.customer.findUnique({
      where: {
        id
      },
      include:{
        phones: true
      }
    });
    if(!response){
        return res.status(404).json({ message: "Cliente no encontrado" });
    }
    
    const sanitizedResponse = {
        ...response,
        phones: response.phones.map((phone) => ({
          ...phone,
          phoneNumber: phone.phoneNumber?.toString() || null,
        })),
      };
  
      res.json(sanitizedResponse);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.get("/detail/:id", async (req, res) => {
  try {
    const now = new Date();
    const appointmentInclude = {
      practitioner: { select: { id: true, name: true, lastName: true, color: true } },
      user: { select: { id: true, name: true, lastName: true } },

    };
    const [customer, nextAppointment] = await Promise.all([
      prisma.customer.findUnique({
        where: { id: req.params.id },
        include: {
          phones: true,
          docs: {
            where: { status: "ACTIVE" },
            include: { versions: { orderBy: { version: "desc" } } },
            orderBy: { createdAt: "asc" },
          },
          appointments: {
            include: appointmentInclude,
            orderBy: { citaDate: "desc" },
            take: 20,
          },
        },
      }),
      prisma.date.findFirst({
        where: {
          customerId: req.params.id,
          citaDate: { gte: now },
        },
        include: appointmentInclude,
        orderBy: { citaDate: "asc" },
      }),
    ]);

    if (!customer) {
      return res.status(404).json({ message: "Cliente no encontrado" });
    }

    logAccess(req, { action: "VIEW_PATIENT", customerId: customer.id });
    return res.json({
      customer: {
        ...customer,
        phones: customer.phones.map((phone) => ({
          ...phone,
          phoneNumber: phone.phoneNumber?.toString() || null,
        })),
      },
      nextAppointment,
    });
  } catch (error) {
    console.error("Customer detail could not be loaded", error);
    return res.status(500).json({ message: "Server error" });
  }
});

router.put("/edit", async (req, res)=>{
    try {
        const id = typeof req.body.id === "string" ? req.body.id : "";
        if (!id) {
          return res.status(400).json({ message: "El cliente no es válido" });
        }

        const existingCustomer = await prisma.customer.findUnique({
          where: { id },
          select: { preferredCommunication: true, legacySourceRow: true, phones: true },
        });
        if (!existingCustomer) {
          return res.status(404).json({ message: "Cliente no encontrado" });
        }

        const enabledPreferredCommunications = new Set(
          preferredCommunications.getEnabledChannels()
        );
        if (existingCustomer.preferredCommunication) {
          enabledPreferredCommunications.add(
            existingCustomer.preferredCommunication
          );
        }

        const { customer, phones } = normalizeCustomerInput(req.body, {
          enabledPreferredCommunications,
        });
        // Si el cliente ya está en el Excel, el nombre y los teléfonos se cambian allí
        // (desde el ordenador del Excel) y llegan con la sincronización. Aquí solo se
        // guarda el email, la forma de contacto y qué teléfono usar para avisos.
        const excelManaged = existingCustomer.legacySourceRow !== null;
        const data = serverCustomerData(customer);
        if (excelManaged) delete data.fullName;

        const updatedCustomer = await prisma.$transaction(async (transaction) => {
          const updated = await transaction.customer.update({
            where: { id },
            data,
          });

          if (excelManaged) {
            const chosen = phones.find((phone) => phone.isCommunicationPhone);
            const match =
              chosen &&
              existingCustomer.phones.find((phone) =>
                chosen.phoneNumber
                  ? String(phone.phoneNumber) === String(chosen.phoneNumber)
                  : phone.rawValue === chosen.rawValue
              );
            if (match) {
              await transaction.phoneNumber.updateMany({
                where: { customerId: id },
                data: { isCommunicationPhone: false },
              });
              await transaction.phoneNumber.update({
                where: { id: match.id },
                data: { isCommunicationPhone: true },
              });
            }
            return updated;
          }

          await transaction.phoneNumber.deleteMany({ where: { customerId: id } });
          if (phones.length) {
            await transaction.phoneNumber.createMany({
              data: phones.map((phone) => ({ ...phone, customerId: id })),
            });
          }

          return updated;
        });

        return res.json({ customer: updatedCustomer });
    } catch (error) {
        if (error instanceof CustomerValidationError) {
          return res.status(400).json({ message: error.message });
        }

        console.error(error);
        return res.status(500).json({ message: "Server error" });
    }
})

// Registro de accesos de un paciente (solo administración).
router.get("/:id/access-log", requireRole("SUPERADMIN", "ADMIN"), async (req, res) => {
  try {
    const entries = await prisma.accessLog.findMany({
      where: { customerId: req.params.id },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    const userIds = [...new Set(entries.map((entry) => entry.userId).filter(Boolean))];
    const users = userIds.length
      ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, lastName: true } })
      : [];
    const names = new Map(users.map((user) => [user.id, `${user.name} ${user.lastName}`.trim()]));
    return res.json({
      entries: entries.map((entry) => ({
        id: entry.id,
        action: entry.action,
        docId: entry.docId,
        createdAt: entry.createdAt,
        userName: names.get(entry.userId) || "Usuario eliminado",
      })),
    });
  } catch (error) {
    console.error("Access log could not be loaded", error);
    return res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;

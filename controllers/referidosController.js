import dotenv from "dotenv";
import { resolveContactEmail } from "../src/services/contact-identity.service.js";
import rdStationClient, { withTrafficSource } from "../src/clients/rdstation.client.js";

dotenv.config();


const rdstation = rdStationClient.marketing;

// Renueva el token compartido de RD (src/clients/rdstation.client.js)
async function UpdateAccessToken() {
	try {
		await rdStationClient.refreshAccessToken();
	} catch (error) {
		console.error("Error al actualizar token", error.message);
	}
}

async function GetContact(email) {
	try {
		const response = await rdstation.get(`/platform/contacts/email:${encodeURIComponent(email)}`);
		return response.data;
	} catch (error) {
		if (error.response && error.response.status === 401) throw new Error("INVALID_TOKEN");
		if (error.response && error.response.status === 404) return null;
		console.error("Error al obtener contacto", error.message);
		return null;
	}
}

// hmmm
async function SendEvent(email, userData) {
	try {
		const response = await rdstation.post("/platform/events?event_type=conversion", {
			event_type: "CONVERSION",
			event_family: "CDP",
			payload: withTrafficSource({
				conversion_identifier: userData.event_name,
				email: email,
				name: userData.name,
				personal_phone: userData.phone
			}, userData.event_name)
		});
		return response.data;
	} catch (error) {
		if (error.response && error.response.status === 401) throw new Error("INVALID_TOKEN");
		if (error.response && error.response.status === 404) return null;
		console.error("Error al enviar evento", error.message);
		return null;
	}
}

async function ObtenerReferidos(req, res) {
	res.header("Access-Control-Allow-Origin", "*");
	res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
	const email = req.query.email;
	const type = req.query.type;
	try {
		if (!email) return res.status(200).send({ cf_referidos: [] });
		const contact = await GetContact(email);
		if (contact) {
			var referidos = JSON.parse(contact.cf_referidos || "[]");
			referidos = referidos.filter(r => !r.type || r.type === type);
			return res.status(200).json(referidos);
		}
	} catch (error) {
		if (error.message === "INVALID_TOKEN") {
			await UpdateAccessToken();

			const contact = await GetContact(email);
			if (contact) {
				var referidos = JSON.parse(contact.cf_referidos || "[]");
				referidos = referidos.filter(r => !r.type || r.type === type);
				return res.status(200).json(referidos);
			}
		}
	}
	return res.status(400).send("Error al obtener referidos");
}

async function RegistrarEvento(req, res) {
	res.header("Access-Control-Allow-Origin", "*");
	res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
	const { phone, email } = req.body;
	const contactEmail = email || (phone ? (await resolveContactEmail({ phone, writeBack: false, context: "register-event" })).email : null);
	if (!contactEmail) return res.status(400).send({ message: "Agrega un email a tu perfil" });
	try {
		const response = await SendEvent(contactEmail, req.body);
		return res.status(200).json(response);
	} catch (error) {
		if (error.message === "INVALID_TOKEN") {
			await UpdateAccessToken();
			const response = await SendEvent(contactEmail, req.body);
			return res.status(200).json(response);
		}
	}
	return res.status(400).send("Error al registrar evento");
}

export { ObtenerReferidos, RegistrarEvento };

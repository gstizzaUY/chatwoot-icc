import axios from "axios";
import dotenv from "dotenv";
import { resolveContactEmail } from "../src/services/contact-identity.service.js";

dotenv.config();

const RDSTATION_URL = process.env.RDSTATION_URL;
const RDSTATION_CLIENT_ID = process.env.RDSTATION_CLIENT_ID;
const RDSTATION_CLIENT_SECRET = process.env.RDSTATION_CLIENT_SECRET;
const RDSTATION_REFRESH_TOKEN = process.env.RDSTATION_REFRESH_TOKEN;

const rdstation = axios.create({
	baseURL: RDSTATION_URL,
	headers: {
		"Content-Type": "application/json"
	}
});

function SetAccessToken(token) {
	rdstation.defaults.headers["Authorization"] = `Bearer ${token}`;
}

async function UpdateAccessToken() {
	const credentials = {
		client_id: RDSTATION_CLIENT_ID,
		client_secret: RDSTATION_CLIENT_SECRET,
		refresh_token: RDSTATION_REFRESH_TOKEN
	};
	try {
		const response = await rdstation.post("/auth/token", credentials);
		//return response.data.access_token;
		const token = response.data.access_token;
		SetAccessToken(token);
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
			payload: {
				conversion_identifier: userData.event_name,
				email: email,
				name: userData.name,
				personal_phone: userData.phone
			}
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
